/*
  route.js — POST /api/auto  (IRGXYMODS MAX v10.0)
  ═════════════════════════════════════════════════════════════════════════
  One-click automation:
    create temp email → send magic link → poll inbox (filtered) →
    extract oobCode → verify → activate premium

  v10 highlights:
    • 4 providers with failover: mail.tm → mail.gw → 1secmail → guerrilla
    • Auto-skip system/welcome emails (fixes Guerrilla Mail welcome bug)
    • Smart email scoring (prioritizes Firebase / Alight Motion)
    • Retry + hard timeout (headers + body) + AbortController
    • Safe JSON parsing (handles empty / truncated / non-JSON)
    • Multi-pass oobCode extraction (QP, HTML entity, URL, base64 MIME)
    • Per-provider time budget + global deadline (Vercel-safe)
    • activeAccount tracked cleanly (no log parsing hack)
    • Every failure path returns JSON with logs — never crashes
    • Stats wrapped in try/catch (Vercel read-only filesystem safe)
  ═════════════════════════════════════════════════════════════════════════
*/

'use strict';

const express = require('express');
const crypto  = require('crypto');
const fetch   = require('node-fetch');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════════════════
   1. SAFE LIB LOADING
   ═══════════════════════════════════════════════════════════════════════ */
let auth, friendlyFirebaseError, incrementStats, getStats;
let LIB_ERROR = null;

try {
  auth = require('../../../lib/auth');
  ({ friendlyFirebaseError } = require('../../../lib/errors'));
  ({ incrementStats, getStats } = require('../../../lib/stats'));
} catch (e) {
  LIB_ERROR = e.message;
}

/* ═══════════════════════════════════════════════════════════════════════
   2. CONFIG
   ═══════════════════════════════════════════════════════════════════════ */
function readInt(key, def, min, max) {
  const v = Number(process.env[key]);
  if (!Number.isFinite(v)) return def;
  return Math.max(min, Math.min(max, Math.round(v)));
}

const CFG = {
  totalBudgetMs:          readInt('AUTO_TOTAL_BUDGET_MS',        55000,  5000, 115000),
  maxPollPerProviderMs:   readInt('AUTO_POLL_MAX_MS',            28000,  3000,  60000),
  pollIntervalMs:         readInt('AUTO_POLL_INTERVAL_MS',        3000,  1000,   8000),
  fetchTimeoutMs:         readInt('AUTO_FETCH_TIMEOUT_MS',        9000,  2000,  15000),
  maxAttemptsPerProvider: readInt('AUTO_ATTEMPTS_PER_PROVIDER',      1,     1,      2),
  reserveAuthMs:          readInt('AUTO_RESERVE_AUTH_MS',        10000,  3000,  20000),
};

const UA = 'irgxymods-auto/10.0 (+https://irgimods.my.id)';
const BASE_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'user-agent': UA,
};

/* ═══════════════════════════════════════════════════════════════════════
   3. UTILITY
   ═══════════════════════════════════════════════════════════════════════ */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const iso   = () => new Date().toISOString();

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return String(url); }
}

/* ═══════════════════════════════════════════════════════════════════════
   4. HTTP HELPERS — timeout covers headers + body
   ═══════════════════════════════════════════════════════════════════════ */
async function fetchRaw(url, opts = {}, timeoutMs = CFG.fetchTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch (_) {}
  }, timeoutMs);

  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      text: text || '',
    };
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.type === 'aborted')) {
      throw new Error(`Timeout ${timeoutMs}ms: ${hostOf(url)}`);
    }
    throw new Error(`Network error (${hostOf(url)}): ${(e && e.message) || e}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, opts = {}, timeoutMs = CFG.fetchTimeoutMs) {
  const r = await fetchRaw(url, opts, timeoutMs);
  const host = hostOf(url);
  const trimmed = (r.text || '').trim();

  let json = null;
  if (trimmed) {
    try { json = JSON.parse(trimmed); } catch (_) { /* not JSON */ }
  }

  if (!r.ok) {
    const detail =
      (json && json.error && (json.error.message || json.error)) ||
      (json && json.message) ||
      trimmed.slice(0, 140).replace(/\s+/g, ' ') ||
      `HTTP ${r.status}`;
    const err = new Error(`${host} [${r.status}]: ${String(detail)}`);
    err.status = r.status;
    throw err;
  }

  if (!json) {
    const preview = trimmed.slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(`Invalid JSON from ${host}: "${preview || '<empty>'}"`);
  }

  return json;
}

/* ═══════════════════════════════════════════════════════════════════════
   5. EMAIL SCORING — hard skip system/welcome, prioritize Firebase
   ═══════════════════════════════════════════════════════════════════════ */
const SYSTEM_SENDER_HINTS = [
  'guerrillamail', 'mail.tm', 'mail.gw', '1secmail',
  'sharklasers', 'grr.la', 'guerrillamail.info',
  'guerrillamail.biz', 'guerrillamail.org', 'guerrillamailblock',
];

const WELCOME_SUBJECT_PATTERNS = [
  /welcome/i, /selamat datang/i, /thank you for using/i,
  /random user/i, /your temp/i, /account created/i,
  /email created/i, /disposable/i, /spam fighter/i,
];

const PRIORITY_SENDER_HINTS = [
  'firebase', 'alightcreative', 'alight-creative', 'alight',
  'accounts.google', 'no-reply', 'noreply', 'donotreply',
];

const PRIORITY_SUBJECT_PATTERNS = [
  /sign[\s-]?in/i, /log[\s-]?in/i, /magic\s*link/i, /alight/i,
  /verif/i, /confirm/i, /security\s*code/i, /your.*code/i,
  /action\s*required/i, /link/i,
];

function analyzeEmail(msg) {
  const from    = String(msg.from || '').toLowerCase();
  const subject = String(msg.subject || '');
  const snippet = String(msg.snippet || '');
  const combined = `${subject} ${snippet}`.toLowerCase();

  // Hard-skip system / welcome emails
  if (SYSTEM_SENDER_HINTS.some(s => from.includes(s))) {
    return { score: -100, reason: `pengirim sistem (${from.slice(0, 40)})` };
  }
  if (WELCOME_SUBJECT_PATTERNS.some(re => re.test(subject) || re.test(snippet))) {
    return { score: -100, reason: `email welcome (${subject.slice(0, 40)})` };
  }

  let score = 1;
  if (PRIORITY_SENDER_HINTS.some(s => from.includes(s))) score += 100;
  if (PRIORITY_SUBJECT_PATTERNS.some(re => re.test(subject))) score += 80;
  if (/alight|firebase|motion/i.test(combined)) score += 50;

  return { score, reason: score > 1 ? 'kandidat' : 'netral' };
}

/* ═══════════════════════════════════════════════════════════════════════
   6. oobCode EXTRACTION — multi-pass, tahan QP / HTML / URL / base64
   ═══════════════════════════════════════════════════════════════════════ */
function decodeQuotedPrintable(str) {
  return String(str)
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return n >= 0 && n <= 255 ? String.fromCharCode(n) : _;
    });
}

function decodeHtmlEntities(str) {
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&#x3D;/gi, '=')
    .replace(/&#61;/gi, '=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function tryUrlDecode(str, rounds = 5) {
  let cur = String(str);
  for (let i = 0; i < rounds; i++) {
    try {
      const dec = decodeURIComponent(cur);
      if (dec === cur) break;
      cur = dec;
    } catch (_) { break; }
  }
  return cur;
}

function tryBase64Mime(text) {
  // If body contains a long base64 blob, try to decode it
  const matches = String(text).match(/[A-Za-z0-9+/=\r\n]{80,}/g);
  if (!matches) return '';
  const decoded = [];
  for (const block of matches) {
    try {
      const clean = block.replace(/[\r\n]/g, '');
      const out = Buffer.from(clean, 'base64').toString('utf8');
      if (/oobCode|firebase|alight/i.test(out)) decoded.push(out);
    } catch (_) {}
  }
  return decoded.join('\n');
}

function sanitizeCode(code) {
  const clean = String(code).replace(/[^A-Za-z0-9_-]/g, '');
  return clean.length >= 10 ? clean : null;
}

function extractOobCode(input) {
  if (!input) return null;

  const base = Array.isArray(input) ? input.join('\n') : String(input);
  const variants = new Set([base]);

  const qp = decodeQuotedPrintable(base);
  variants.add(qp);

  const html = decodeHtmlEntities(qp);
  variants.add(html);

  const unescaped = html
    .replace(/\\\//g, '/')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&');
  variants.add(unescaped);
  variants.add(tryUrlDecode(unescaped, 5));
  variants.add(tryUrlDecode(base, 5));

  const b64 = tryBase64Mime(base);
  if (b64) variants.add(b64);

  for (const v of variants) {
    // 1) oobCode=TOKEN / oobCode%3DTOKEN / oobCode%253DTOKEN
    let m = v.match(/oobCode(?:=|%3D|%253D)["']?([A-Za-z0-9_-]{10,})/i);
    if (m) { const c = sanitizeCode(m[1]); if (c) return c; }

    // 2) JSON: "oobCode": "TOKEN"
    m = v.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (m) { const c = sanitizeCode(m[1]); if (c) return c; }

    // 3) mode=signIn + oobCode
    m = v.match(/mode=signIn[^"'\s]*?oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (m) { const c = sanitizeCode(m[1]); if (c) return c; }
  }

  return null;
}

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ═══════════════════════════════════════════════════════════════════════
   7. PROVIDERS — common interface:
        { provider, address, listMessages(), fetchMessageContent(id) }
      listMessages() returns array of { id, from, subject, snippet }
   ═══════════════════════════════════════════════════════════════════════ */

/* ── 7.1 Mail.tm / Mail.gw (identical API) ── */
async function createMailTmLike(baseUrl, providerName) {
  const domainsData = await fetchJson(`${baseUrl}/domains`, { headers: BASE_HEADERS });
  const all = domainsData['hydra:member'] ||
              domainsData.data ||
              (Array.isArray(domainsData) ? domainsData : []);
  const active = all.filter(d => d && d.domain && d.isActive !== false && d.isPrivate !== true);
  const chosen = active[0] || all[0];

  if (!chosen || !chosen.domain) {
    throw new Error(`${providerName}: tidak ada domain tersedia`);
  }

  const username = 'neo' + crypto.randomBytes(5).toString('hex');
  const address  = `${username}@${chosen.domain}`;
  const password = crypto.randomBytes(14).toString('base64url') + 'X1!';

  await fetchJson(`${baseUrl}/accounts`, {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ address, password }),
  });

  const tokenData = await fetchJson(`${baseUrl}/token`, {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ address, password }),
  });

  if (!tokenData.token) throw new Error(`${providerName}: token kosong`);
  const authHeaders = { ...BASE_HEADERS, authorization: `Bearer ${tokenData.token}` };

  return {
    provider: providerName,
    address,

    async listMessages() {
      const data = await fetchJson(`${baseUrl}/messages?page=1`, { headers: authHeaders });
      const arr = data['hydra:member'] || data.messages || data.data || (Array.isArray(data) ? data : []);
      return arr
        .map(m => ({
          id: m && m.id,
          from: (m && m.from && (m.from.address || m.from.name)) || (m && m.from) || '',
          subject: (m && m.subject) || '',
          snippet: (m && m.intro) || '',
        }))
        .filter(m => m.id != null);
    },

    async fetchMessageContent(id) {
      // Prefer JSON endpoint (cleaner than raw MIME)
      try {
        const full = await fetchJson(
          `${baseUrl}/messages/${encodeURIComponent(id)}`,
          { headers: authHeaders }
        );
        const parts = [];
        if (Array.isArray(full.text)) parts.push(...full.text);
        else if (typeof full.text === 'string') parts.push(full.text);
        if (Array.isArray(full.html)) parts.push(...full.html);
        else if (typeof full.html === 'string') parts.push(full.html);
        const joined = parts.filter(Boolean).join('\n');
        if (joined.trim()) return joined;
      } catch (_) { /* fall through to download */ }

      const raw = await fetchRaw(
        `${baseUrl}/messages/${encodeURIComponent(id)}/download`,
        { headers: authHeaders }
      );
      if (!raw.ok) throw new Error(`${providerName}: HTTP ${raw.status} untuk msg ${id}`);
      return raw.text || '';
    },
  };
}

/* ── 7.2 1secmail ── */
const ONESEC = 'https://www.1secmail.com/api/v1/';

async function create1secmail() {
  const data = await fetchJson(`${ONESEC}?action=genRandomMailbox&count=1`, { headers: BASE_HEADERS });
  const address = Array.isArray(data) ? data[0] : (data && data.email);
  if (!address || !address.includes('@')) throw new Error('1secmail: mailbox gagal dibuat');

  const [login, domain] = address.split('@');

  return {
    provider: '1secmail',
    address,

    async listMessages() {
      const arr = await fetchJson(
        `${ONESEC}?action=getMessages&login=${encodeURIComponent(login)}&domain=${encodeURIComponent(domain)}`,
        { headers: BASE_HEADERS }
      );
      const list = Array.isArray(arr) ? arr : (arr && (arr.messages || arr.data)) || [];
      return list
        .map(m => ({
          id: m && m.id,
          from: (m && m.from) || '',
          subject: (m && m.subject) || '',
          snippet: (m && m.intro) || '',
        }))
        .filter(m => m.id != null);
    },

    async fetchMessageContent(id) {
      const msg = await fetchJson(
        `${ONESEC}?action=readMessage&login=${encodeURIComponent(login)}&domain=${encodeURIComponent(domain)}&id=${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      return [msg && msg.body, msg && msg.textBody, msg && msg.htmlBody]
        .filter(Boolean).join('\n');
    },
  };
}

/* ── 7.3 Guerrilla Mail ── */
const GM = 'https://api.guerrillamail.com/ajax.php';

async function createGuerrilla() {
  const data = await fetchJson(
    `${GM}?f=get_email_address&lang=en&site=guerrillamail.com`,
    { headers: BASE_HEADERS }
  );
  const address = data && data.email_addr;
  const sid     = (data && (data.sid_token || data.sid)) || '';
  if (!address || !address.includes('@')) throw new Error('guerrilla: alamat gagal dibuat');

  return {
    provider: 'guerrilla',
    address,

    async listMessages() {
      let arr = [];
      try {
        const d = await fetchJson(
          `${GM}?f=get_email_list&offset=0&sid_token=${encodeURIComponent(sid)}`,
          { headers: BASE_HEADERS }
        );
        arr = d.list || d.email_list || (Array.isArray(d) ? d : []);
      } catch (_) {
        const d2 = await fetchJson(
          `${GM}?f=check_email&seq=0&sid_token=${encodeURIComponent(sid)}`,
          { headers: BASE_HEADERS }
        );
        arr = d2.list || d2.email_list || [];
      }

      return arr
        .map(m => ({
          id: m && (m.mail_id != null ? m.mail_id : m.id),
          from: (m && (m.mail_from || m.from)) || '',
          subject: (m && (m.mail_subject || m.subject)) || '',
          snippet: (m && (m.mail_excerpt || m.excerpt)) || '',
        }))
        .filter(m => m.id != null);
    },

    async fetchMessageContent(id) {
      const d = await fetchJson(
        `${GM}?f=fetch_email&email_id=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sid)}`,
        { headers: BASE_HEADERS }
      );
      const parts = [];
      if (typeof d.mail_body === 'string') parts.push(d.mail_body);
      if (typeof d.mail_body_nohtml === 'string') parts.push(d.mail_body_nohtml);
      if (typeof d.mail_body === 'string') parts.push(stripHtml(d.mail_body));
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════
   8. POLL — filter welcome emails, verify content, return { oobCode, account }
   ═══════════════════════════════════════════════════════════════════════ */
async function pollProvider(account, deadline, state, log) {
  const { seen } = state;
  let lastErrLog = 0;

  while (Date.now() < deadline) {
    let messages = [];
    try {
      messages = await account.listMessages();
    } catch (e) {
      if (Date.now() - lastErrLog > 10000) {
        log.push({
          step: 'warn',
          message: `Poll ${account.provider}: ${e.message}`,
          at: iso(),
        });
        lastErrLog = Date.now();
      }
    }

    // Score and filter
    const candidates = [];
    for (const m of messages) {
      if (!m || m.id == null) continue;
      const key = `${account.provider}:${m.id}`;
      if (seen.has(key)) continue;

      const analysis = analyzeEmail(m);
      if (analysis.score < 0) {
        seen.add(key);
        log.push({
          step: 'poll',
          message: `Skip "${String(m.subject || '?').slice(0, 55)}" — ${analysis.reason}`,
          at: iso(),
        });
        continue;
      }
      candidates.push({ msg: m, analysis });
    }

    // Highest priority first
    candidates.sort((a, b) => b.analysis.score - a.analysis.score);

    for (const { msg, analysis } of candidates) {
      const key = `${account.provider}:${msg.id}`;
      seen.add(key);

      log.push({
        step: 'poll',
        message: `Kandidat (score ${analysis.score}): "${String(msg.subject || '?').slice(0, 55)}"`,
        at: iso(),
      });

      let body;
      try {
        body = await account.fetchMessageContent(msg.id);
      } catch (e) {
        log.push({
          step: 'warn',
          message: `Fetch isi msg ${msg.id}: ${e.message}`,
          at: iso(),
        });
        continue;
      }

      const oobCode = extractOobCode(body);
      if (oobCode) {
        log.push({
          step: 'extract',
          message: `oobCode ditemukan via ${account.provider}: ${oobCode.slice(0, 14)}...`,
          at: iso(),
        });
        return { oobCode, message: msg, account };
      }

      const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);
      log.push({
        step: 'warn',
        message: `Tidak ada oobCode di "${String(msg.from || '?').slice(0, 40)}". Preview: ${preview}`,
        at: iso(),
      });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(CFG.pollIntervalMs, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════
   9. MAIN HANDLER — POST /api/auto
   ═══════════════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const push = (step, message) => log.push({ step, message, at: iso() });
  const startedAt = Date.now();
  const deadline  = startedAt + CFG.totalBudgetMs;

  // Lib load check
  if (LIB_ERROR) {
    return res.status(500).json({
      success: false,
      message: `Modul lib gagal dimuat: ${LIB_ERROR}. Pastikan lib/auth.js, lib/errors.js, lib/stats.js ada.`,
      log: [],
    });
  }

  try {
    push('init', `Auto mode dimulai (budget ${Math.round(CFG.totalBudgetMs / 1000)}s)`);

    const PROVIDERS = [
      { name: 'mail.tm',   create: () => createMailTmLike('https://api.mail.tm', 'mail.tm') },
      { name: 'mail.gw',   create: () => createMailTmLike('https://api.mail.gw', 'mail.gw') },
      { name: '1secmail',  create: () => create1secmail() },
      { name: 'guerrilla', create: () => createGuerrilla() },
    ];

    const state = { seen: new Set() };
    let found = null;

    for (let i = 0; i < PROVIDERS.length; i++) {
      const prov = PROVIDERS[i];
      const remainingProviders = PROVIDERS.length - i;

      // Global budget check
      const budgetLeft = deadline - Date.now() - CFG.reserveAuthMs;
      if (budgetLeft < 3500) {
        push('warn', `Budget tidak cukup untuk coba ${prov.name}`);
        break;
      }

      /* ── Create account ── */
      let account = null;
      for (let attempt = 1; attempt <= CFG.maxAttemptsPerProvider; attempt++) {
        if (deadline - Date.now() - CFG.reserveAuthMs < 3000) break;
        try {
          push('email', `Mencoba ${prov.name}${CFG.maxAttemptsPerProvider > 1 ? ` (${attempt}/${CFG.maxAttemptsPerProvider})` : ''}...`);
          account = await prov.create();
          push('email', `Email siap (${prov.name}): ${account.address}`);
          break;
        } catch (e) {
          push('warn', `${prov.name} gagal buat email: ${e.message}`);
          if (attempt < CFG.maxAttemptsPerProvider) await sleep(800);
        }
      }
      if (!account) continue;

      /* ── Send magic link ── */
      if (deadline - Date.now() - CFG.reserveAuthMs < 2500) {
        push('warn', `Budget tidak cukup untuk kirim link via ${prov.name}`);
        continue;
      }

      push('link', `Kirim magic link ke ${account.address}...`);
      try {
        const lr = await auth.link(account.address);
        if (!lr || !lr.ok) {
          push('warn', `${prov.name} link ditolak: ${friendlyFirebaseError((lr && lr.why) || 'unknown')}`);
          continue;
        }
        push('link', 'Magic link terkirim');
      } catch (e) {
        push('warn', `${prov.name} link error: ${e.message}`);
        continue;
      }

      /* ── Poll inbox ── */
      const timeLeft = Math.max(0, deadline - Date.now() - CFG.reserveAuthMs);
      const pollBudget = Math.min(
        CFG.maxPollPerProviderMs,
        Math.max(4000, Math.floor(timeLeft / remainingProviders))
      );
      const pollDeadline = Math.min(deadline - CFG.reserveAuthMs, Date.now() + pollBudget);

      push('poll', `Menunggu email (${Math.round((pollDeadline - Date.now()) / 1000)}s, ${prov.name})...`);

      try {
        found = await pollProvider(account, pollDeadline, state, log);
      } catch (e) {
        push('warn', `Poll ${prov.name} error: ${e.message}`);
        found = null;
      }

      if (found) break;

      push('warn', `${prov.name}: email verifikasi tidak masuk dalam window`);
    }

    /* ── No email found ── */
    if (!found) {
      const msg = 'Email verifikasi tidak diterima dari semua provider dalam batas waktu. Coba lagi atau pakai Manual Mode.';
      push('error', msg);
      return res.json({
        success: false,
        message: msg,
        log,
        durationMs: Date.now() - startedAt,
      });
    }

    const finalEmail = found.account.address;
    const finalProvider = found.account.provider;

    /* ── Verify oobCode ── */
    push('verify', `Verifikasi oobCode (${found.oobCode.slice(0, 12)}...)`);
    let v;
    try {
      v = await auth.auth(finalEmail, found.oobCode);
    } catch (e) {
      push('error', `auth.auth exception: ${e.message}`);
      return res.json({
        success: false,
        message: e.message,
        log,
        durationMs: Date.now() - startedAt,
      });
    }

    if (!v || !v.ok) {
      const msg = friendlyFirebaseError((v && v.why) || 'verifikasi gagal');
      push('error', `Verifikasi gagal: ${msg}`);
      return res.json({
        success: false,
        message: msg,
        log,
        durationMs: Date.now() - startedAt,
      });
    }
    push('verify', 'Verifikasi berhasil');

    /* ── Activate premium ── */
    push('premium', 'Mengaktifkan premium...');
    let premium;
    try {
      premium = await auth.pro(v.id);
    } catch (e) {
      premium = { ok: false, why: e.message || 'auth.pro exception', order: null };
    }

    let stats;
    try {
      stats = premium.ok ? incrementStats() : getStats();
    } catch (_) {
      stats = { total: 0, today: 0 };
    }

    const now = new Date();
    const until = new Date(now);
    until.setFullYear(until.getFullYear() + 1);

    if (premium.ok) {
      push('done', `Premium aktif! order: ${premium.order}`);
    } else {
      push('warn', `Login berhasil, premium gagal: ${premium.why}`);
    }

    return res.json({
      success: Boolean(premium.ok),
      message: premium.ok
        ? `Premium aktif untuk ${finalEmail}`
        : `Login berhasil, tapi aktivasi premium gagal: ${premium.why}`,
      data: {
        stats,
        email: finalEmail,
        provider: finalProvider,
        uid: v.uid,
        orderId: premium.order || null,
        status: premium.ok ? 'ACTIVE' : 'INACTIVE',
        membershipStatus: premium.ok ? 'PREMIUM_ACTIVE' : 'LOGIN_ONLY',
        planName: 'Alight Motion Pro / Member',
        subscriptionType: 'Yearly VIP License',
        activatedAt: now.toISOString(),
        validUntil: until.toLocaleDateString('id-ID', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
        idToken: v.id,
        refreshToken: v.ref,
        isNewUser: v.baru,
        premiumError: premium.ok ? null : premium.why,
      },
      log,
      durationMs: Date.now() - startedAt,
    });
  } catch (e) {
    push('error', (e && e.message) || String(e));
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: (e && e.message) || 'Internal error',
        log,
        durationMs: Date.now() - startedAt,
      });
    }
  }
});

module.exports = router;