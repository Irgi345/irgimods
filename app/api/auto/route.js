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
  totalBudgetMs:        readInt('AUTO_TOTAL_BUDGET_MS',       55000,  5000, 115000),
  maxPollPerProviderMs: readInt('AUTO_POLL_MAX_MS',           30000,  4000,  60000),
  pollIntervalMs:       readInt('AUTO_POLL_INTERVAL_MS',       2000,  1000,   5000),
  fetchTimeoutMs:       readInt('AUTO_FETCH_TIMEOUT_MS',       9000,  2000,  15000),
  reserveAuthMs:        readInt('AUTO_RESERVE_AUTH_MS',       10000,  3000,  20000),
  graceDelayMs:         readInt('AUTO_GRACE_DELAY_MS',         2500,  1000,   8000),
  sendLinkAttempts:     readInt('AUTO_SEND_LINK_ATTEMPTS',        2,     1,      3),
  emptyBodyRetries:     readInt('AUTO_EMPTY_BODY_RETRIES',        2,     1,      4),
  emptyBodyRetryDelay:  readInt('AUTO_EMPTY_BODY_RETRY_MS',    1500,   500,   4000),
};

const BASE_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'user-agent': 'irgxymods-auto/11.0 (+https://irgimods.my.id)',
};

/* ═══════════════════════════════════════════════════════════════════════
   3. UTILITIES
   ═══════════════════════════════════════════════════════════════════════ */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const iso   = () => new Date().toISOString();
const sec   = ms => Math.round(ms / 1000);

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return String(url); }
}

/* ═══════════════════════════════════════════════════════════════════════
   4. HTTP HELPERS
   ═══════════════════════════════════════════════════════════════════════ */
async function fetchRaw(url, opts = {}, timeoutMs = CFG.fetchTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const text = await res.text();
    return {
      ok: res.ok, status: res.status, statusText: res.statusText,
      headers: res.headers, text: text || '',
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
    try { json = JSON.parse(trimmed); } catch (_) {}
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
   5. EMAIL SCORING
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
  /verify your account/i,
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
   6. oobCode EXTRACTION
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
    let m = v.match(/oobCode(?:=|%3D|%253D)["']?([A-Za-z0-9_-]{10,})/i);
    if (m) { const c = sanitizeCode(m[1]); if (c) return c; }

    m = v.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (m) { const c = sanitizeCode(m[1]); if (c) return c; }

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
   7. EMPTY BODY DETECTOR
   ═══════════════════════════════════════════════════════════════════════ */
function isEffectivelyEmpty(body) {
  if (!body) return true;
  const text = String(body).trim();
  if (!text) return true;
  if (/^<pre>\s*<\/pre>$/i.test(text)) return true;
  if (/^<html>[\s\S]*<body>\s*<\/body>[\s\S]*<\/html>$/i.test(text)) return true;

  // Strip HTML and check remaining length
  const stripped = stripHtml(text);
  if (stripped.length < 20) {
    // Too short to contain oobCode (oobCode is usually 30+ chars)
    // BUT: allow if it's not obviously empty
    if (/^[\s.…]+$/.test(stripped)) return true;
  }
  return false;
}

/* ═══════════════════════════════════════════════════════════════════════
   8. PROVIDERS
   ═══════════════════════════════════════════════════════════════════════ */

/* ── 8.1 Mail.tm / Mail.gw ── */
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
      } catch (_) {}

      const raw = await fetchRaw(
        `${baseUrl}/messages/${encodeURIComponent(id)}/download`,
        { headers: authHeaders }
      );
      if (!raw.ok) throw new Error(`${providerName}: HTTP ${raw.status} untuk msg ${id}`);
      return raw.text || '';
    },
  };
}

/* ── 8.2 Guerrilla Mail ── */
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

      // Prioritas: mail_body_nohtml (paling bersih)
      if (typeof d.mail_body_nohtml === 'string' && d.mail_body_nohtml.trim()) {
        parts.push(d.mail_body_nohtml);
      }
      // Fallback: mail_body (HTML)
      if (typeof d.mail_body === 'string' && d.mail_body.trim()) {
        parts.push(d.mail_body);
        const stripped = stripHtml(d.mail_body);
        if (stripped) parts.push(stripped);
      }
      // Objek body (jarang tapi mungkin)
      if (d.mail_body && typeof d.mail_body === 'object') {
        parts.push(JSON.stringify(d.mail_body));
      }

      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════
   9. POLLING WITH EMPTY BODY RETRY
   ═══════════════════════════════════════════════════════════════════════ */
async function pollProvider(account, deadline, state, log) {
  const { seen } = state;
  const emptyRetries = state.emptyRetries || new Map();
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

    candidates.sort((a, b) => b.analysis.score - a.analysis.score);

    for (const { msg, analysis } of candidates) {
      const key = `${account.provider}:${msg.id}`;
      const retries = emptyRetries.get(key) || 0;

      log.push({
        step: 'poll',
        message: `Kandidat (score ${analysis.score}${retries ? `, retry ${retries}` : ''}): "${String(msg.subject || '?').slice(0, 55)}"`,
        at: iso(),
      });

      let body;
      try {
        body = await account.fetchMessageContent(msg.id);
      } catch (e) {
        log.push({
          step: 'warn',
          message: `Fetch msg ${msg.id}: ${e.message}`,
          at: iso(),
        });
        seen.add(key);
        continue;
      }

      // If empty body → retry
      if (isEffectivelyEmpty(body)) {
        if (retries < CFG.emptyBodyRetries) {
          emptyRetries.set(key, retries + 1);
          log.push({
            step: 'warn',
            message: `Body kosong (${retries + 1}/${CFG.emptyBodyRetries}), retry fetch dalam ${CFG.emptyBodyRetryDelay}ms`,
            at: iso(),
          });
          await sleep(CFG.emptyBodyRetryDelay);
          // Re-fetch immediately
          try {
            body = await account.fetchMessageContent(msg.id);
          } catch (_) { /* ignore */ }
        }
        if (isEffectivelyEmpty(body)) {
          seen.add(key);
          const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);
          log.push({
            step: 'warn',
            message: `Body tetap kosong setelah retry. Preview: ${preview || '<empty>'}`,
            at: iso(),
          });
          continue;
        }
      }

      // Body OK → try to extract oobCode
      const oobCode = extractOobCode(body);
      if (oobCode) {
        log.push({
          step: 'extract',
          message: `oobCode ditemukan via ${account.provider}: ${oobCode.slice(0, 14)}...`,
          at: iso(),
        });
        seen.add(key);
        return { oobCode, message: msg, account };
      }

      const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);
      log.push({
        step: 'warn',
        message: `Tidak ada oobCode di "${String(msg.from || '?').slice(0, 40)}". Preview: ${preview}`,
        at: iso(),
      });
      seen.add(key);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(CFG.pollIntervalMs, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════
   10. MAIN HANDLER
   ═══════════════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const push = (step, message) => log.push({ step, message, at: iso() });
  const startedAt = Date.now();
  const deadline  = startedAt + CFG.totalBudgetMs;

  if (LIB_ERROR) {
    return res.status(500).json({
      success: false,
      message: `Modul lib gagal dimuat: ${LIB_ERROR}. Pastikan lib/auth.js, lib/errors.js, lib/stats.js ada.`,
      log: [],
    });
  }

  try {
    push('init', `Auto mode v11 dimulai (budget ${sec(CFG.totalBudgetMs)}s, poll max ${sec(CFG.maxPollPerProviderMs)}s/provider)`);

    const PROVIDERS = [
      { name: 'mail.tm',   create: () => createMailTmLike('https://api.mail.tm', 'mail.tm') },
      { name: 'mail.gw',   create: () => createMailTmLike('https://api.mail.gw', 'mail.gw') },
      { name: 'guerrilla', create: () => createGuerrilla() },
    ];

    const state = { seen: new Set(), emptyRetries: new Map() };
    let found = null;

    for (let i = 0; i < PROVIDERS.length; i++) {
      const prov = PROVIDERS[i];
      const remainingProviders = PROVIDERS.length - i;
      const budgetLeft = deadline - Date.now() - CFG.reserveAuthMs;

      if (budgetLeft < 5000) {
        push('warn', `Budget tidak cukup untuk ${prov.name} (sisa ${sec(budgetLeft)}s)`);
        break;
      }

      push('init', `[${i + 1}/${PROVIDERS.length}] Mencoba ${prov.name} (sisa ${sec(budgetLeft)}s)`);

      /* ── Create account ── */
      let account = null;
      try {
        account = await prov.create();
        push('email', `Email siap (${prov.name}): ${account.address}`);
      } catch (e) {
        push('warn', `${prov.name} gagal buat email: ${e.message}`);
        continue;
      }

      /* ── Send link with retry ── */
      let linkOk = false;
      for (let attempt = 1; attempt <= CFG.sendLinkAttempts; attempt++) {
        if (deadline - Date.now() - CFG.reserveAuthMs < 3000) {
          push('warn', 'Budget habis sebelum kirim link');
          break;
        }
        try {
          const lr = await auth.link(account.address);
          if (lr && lr.ok) {
            linkOk = true;
            push('link', `Magic link terkirim${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
            break;
          }
          push('warn', `${prov.name} link attempt ${attempt} ditolak: ${friendlyFirebaseError((lr && lr.why) || 'unknown')}`);
        } catch (e) {
          push('warn', `${prov.name} link attempt ${attempt} error: ${e.message}`);
        }
        if (attempt < CFG.sendLinkAttempts) await sleep(800);
      }
      if (!linkOk) continue;

      /* ── Grace delay ── */
      push('poll', `Menunggu ${CFG.graceDelayMs}ms untuk Firebase queue...`);
      await sleep(CFG.graceDelayMs);

      /* ── Poll with adaptive budget ── */
      const timeLeft = Math.max(0, deadline - Date.now() - CFG.reserveAuthMs);
      // First provider gets up to 60% of remaining, but capped at maxPoll
      const weighted = i === 0 ? Math.floor(timeLeft * 0.65) : Math.floor(timeLeft / remainingProviders);
      const pollBudget = Math.min(CFG.maxPollPerProviderMs, Math.max(5000, weighted));
      const pollDeadline = Math.min(deadline - CFG.reserveAuthMs, Date.now() + pollBudget);

      push('poll', `Menunggu email (${sec(pollBudget)}s, ${prov.name})...`);

      try {
        found = await pollProvider(account, pollDeadline, state, log);
      } catch (e) {
        push('warn', `Poll ${prov.name} error: ${e.message}`);
        found = null;
      }

      if (found) break;

      push('warn', `${prov.name}: email tidak masuk dalam ${sec(pollBudget)}s`);
    }

    /* ── No email found ── */
    if (!found) {
      const elapsed = sec(Date.now() - startedAt);
      const msg = `Email verifikasi tidak diterima dari semua provider dalam ${elapsed}s. Coba lagi, naikkan AUTO_TOTAL_BUDGET_MS, atau pakai Manual Mode.`;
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

    /* ── Verify ── */
    push('verify', `Verifikasi oobCode (${found.oobCode.slice(0, 12)}...)`);
    let v;
    try {
      v = await auth.auth(finalEmail, found.oobCode);
    } catch (e) {
      push('error', `auth.auth exception: ${e.message}`);
      return res.json({
        success: false, message: e.message, log,
        durationMs: Date.now() - startedAt,
      });
    }

    if (!v || !v.ok) {
      const msg = friendlyFirebaseError((v && v.why) || 'verifikasi gagal');
      push('error', `Verifikasi gagal: ${msg}`);
      return res.json({
        success: false, message: msg, log,
        durationMs: Date.now() - startedAt,
      });
    }
    push('verify', 'Verifikasi berhasil');

    /* ── Premium ── */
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
        ? `Premium aktif untuk ${finalEmail} (via ${finalProvider})`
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
          year: 'numeric', month: 'long', day: 'numeric',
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