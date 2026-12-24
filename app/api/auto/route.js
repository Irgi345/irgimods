/*
  route-auto.js — POST /api/auto
  One-click full automation with multi-provider fallback
*/

'use strict';

const express = require('express');
const crypto  = require('crypto');
const fetch   = require('node-fetch');
const auth    = require('../../../lib/auth');
const { friendlyFirebaseError } = require('../../../lib/errors');
const { incrementStats, getStats } = require('../../../lib/stats');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════
   CONFIG — override via Vercel env vars jika perlu
   ═══════════════════════════════════════════════════════════ */
const CFG = {
  // Total waktu maksimal untuk seluruh operasi (ms)
  totalBudgetMs:     num(process.env.AUTO_TOTAL_BUDGET_MS, 58000, 10000, 115000),
  // Maksimal waktu polling inbox (ms)
  maxPollMs:         num(process.env.AUTO_MAX_POLL_MS, 55000, 5000, 90000),
  // Interval antar poll inbox (ms)
  pollIntervalMs:    num(process.env.AUTO_POLL_INTERVAL_MS, 3000, 1000, 10000),
  // Timeout per HTTP fetch (ms) — termasuk baca body
  fetchTimeoutMs:    num(process.env.AUTO_FETCH_TIMEOUT_MS, 12000, 2000, 20000),
  // Berapa kali retry per provider sebelum pindah ke fallback
  maxAttemptsPer:    num(process.env.AUTO_MAX_ATTEMPTS_PER_PROVIDER, 1, 1, 3),
};

function num(val, def, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ═══════════════════════════════════════════════════════════
   FETCH HELPERS — timeout mencakup header + body
   ═══════════════════════════════════════════════════════════ */
async function fetchText(url, opts = {}, ms = CFG.fetchTimeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, statusText: res.statusText, text };
  } catch (e) {
    if (e.name === 'AbortError' || e.type === 'aborted') {
      throw new Error(`Timeout ${ms}ms: ${safeHost(url)}`);
    }
    throw new Error(`Network error (${safeHost(url)}): ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, opts = {}, ms = CFG.fetchTimeoutMs) {
  const r = await fetchText(url, opts, ms);
  const host = safeHost(url);

  // Coba parse JSON apa pun statusnya (body error biasanya JSON juga)
  let json = null;
  if (r.text && r.text.trim()) {
    try { json = JSON.parse(r.text); } catch (_) { /* not JSON */ }
  }

  if (!r.ok) {
    const errMsg =
      (json && json.error && json.error.message) ||
      (json && json.message) ||
      (json && json.error) ||
      (r.text || '').slice(0, 120).replace(/\s+/g, ' ').trim() ||
      `HTTP ${r.status}`;
    throw new Error(`${host} (HTTP ${r.status}): ${errMsg}`);
  }

  if (!json) {
    const preview = (r.text || '').slice(0, 120).replace(/\s+/g, ' ').trim();
    throw new Error(`Invalid JSON from ${host} (HTTP ${r.status}): "${preview}"`);
  }
  return json;
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch (_) { return url; }
}

/* ═══════════════════════════════════════════════════════════
   PROVIDER 1: Mail.tm
   ═══════════════════════════════════════════════════════════ */
const MAILTM = 'https://api.mail.tm';

async function providerMailTm() {
  const domainData = await fetchJson(`${MAILTM}/domains`, {
    headers: { accept: 'application/json', 'user-agent': 'irgxymods/1.0' }
  });
  const domains = domainData['hydra:member'] || domainData.data || [];
  if (!domains.length) throw new Error('mail.tm: no domains available');
  const domain = domains[0].domain;

  const username = 'neo' + crypto.randomBytes(5).toString('hex');
  const address  = `${username}@${domain}`;
  const password = crypto.randomBytes(12).toString('base64url') + 'X1!';

  await fetchJson(`${MAILTM}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ address, password })
  });

  const tokenData = await fetchJson(`${MAILTM}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ address, password })
  });
  if (!tokenData.token) throw new Error('mail.tm: no token returned');
  const token = tokenData.token;

  return {
    provider: 'mail.tm',
    address,
    async checkInbox() {
      const d = await fetchJson(`${MAILTM}/messages`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' }
      });
      const msgs = d['hydra:member'] || d.data || [];
      return msgs.length ? { id: msgs[0].id } : null;
    },
    async fetchMessage(messageId) {
      const r = await fetchText(`${MAILTM}/messages/${messageId}/download`, {
        headers: { authorization: `Bearer ${token}` }
      });
      if (!r.ok) throw new Error(`mail.tm fetch msg ${messageId}: HTTP ${r.status}`);
      return r.text;
    }
  };
}

/* ═══════════════════════════════════════════════════════════
   PROVIDER 2: 1secmail
   ═══════════════════════════════════════════════════════════ */
const ONESEC = 'https://www.1secmail.com/api/v1/';

async function provider1secmail() {
  const data = await fetchJson(`${ONESEC}?action=genRandomMailbox&count=1`, {
    headers: { accept: 'application/json' }
  });
  if (!Array.isArray(data) || !data[0]) throw new Error('1secmail: no mailbox returned');
  const address = data[0];
  const [login, domain] = address.split('@');

  return {
    provider: '1secmail',
    address,
    async checkInbox() {
      const list = await fetchJson(
        `${ONESEC}?action=getMessages&login=${encodeURIComponent(login)}&domain=${encodeURIComponent(domain)}`,
        { headers: { accept: 'application/json' } }
      );
      if (!Array.isArray(list) || !list.length) return null;
      return { id: list[0].id };
    },
    async fetchMessage(messageId) {
      const msg = await fetchJson(
        `${ONESEC}?action=readMessage&login=${encodeURIComponent(login)}&domain=${encodeURIComponent(domain)}&id=${messageId}`,
        { headers: { accept: 'application/json' } }
      );
      return [msg.body, msg.textBody, msg.htmlBody].filter(Boolean).join('\n');
    }
  };
}

/* ═══════════════════════════════════════════════════════════
   PROVIDER 3: Guerrilla Mail
   ═══════════════════════════════════════════════════════════ */
const GM = 'https://api.guerrillamail.com/ajax.php';

async function providerGuerrilla() {
  const data = await fetchJson(`${GM}?f=get_email_address&lang=en`, {
    headers: { accept: 'application/json' }
  });
  if (!data.email_addr) throw new Error('guerrilla: no email returned');
  const address = data.email_addr;
  const sid = data.sid_token || '';

  return {
    provider: 'guerrilla',
    address,
    async checkInbox() {
      const d = await fetchJson(
        `${GM}?f=check_email&seq=0&sid_token=${encodeURIComponent(sid)}`,
        { headers: { accept: 'application/json' } }
      );
      const list = d.list || [];
      return list.length ? { id: list[0].mail_id } : null;
    },
    async fetchMessage(messageId) {
      const d = await fetchJson(
        `${GM}?f=fetch_email&email_id=${messageId}&sid_token=${encodeURIComponent(sid)}`,
        { headers: { accept: 'application/json' } }
      );
      return [d.mail_body, d.mail_body_nohtml].filter(Boolean).join('\n');
    }
  };
}

/* ═══════════════════════════════════════════════════════════
   ORCHESTRATOR — coba semua provider dengan fallback
   ═══════════════════════════════════════════════════════════ */
async function createMailAccount(log, deadline) {
  const providers = [
    { name: 'mail.tm',   fn: providerMailTm },
    { name: '1secmail',  fn: provider1secmail },
    { name: 'guerrilla', fn: providerGuerrilla },
  ];

  let lastError = null;
  for (const { name, fn } of providers) {
    for (let attempt = 1; attempt <= CFG.maxAttemptsPer; attempt++) {
      // Sisa waktu harus cukup untuk minimal polling + verify
      if (Date.now() >= deadline - 15000) {
        throw new Error('Waktu tidak cukup untuk mencoba provider lain');
      }
      try {
        log.push({
          step: 'email',
          message: `Mencoba ${name} (percobaan ${attempt}/${CFG.maxAttemptsPer})...`,
          at: new Date().toISOString()
        });
        const acct = await fn();
        log.push({
          step: 'email',
          message: `Email dibuat via ${name}: ${acct.address}`,
          at: new Date().toISOString()
        });
        return acct;
      } catch (e) {
        lastError = e;
        log.push({
          step: 'warn',
          message: `${name} gagal: ${e.message}`,
          at: new Date().toISOString()
        });
        if (attempt < CFG.maxAttemptsPer) await sleep(1000);
      }
    }
  }
  throw new Error(`Semua provider email gagal. Error terakhir: ${lastError?.message || 'unknown'}`);
}

/* ═══════════════════════════════════════════════════════════
   POLL INBOX — sampai deadline atau email masuk
   ═══════════════════════════════════════════════════════════ */
async function pollInbox(account, deadline, log) {
  const started = Date.now();
  let lastWarnAt = 0;

  while (Date.now() < deadline) {
    try {
      const found = await account.checkInbox();
      if (found) {
        log.push({
          step: 'poll',
          message: `Email diterima (id: ${found.id})`,
          at: new Date().toISOString()
        });
        return found;
      }
    } catch (e) {
      // Jangan spam log — hanya catat sekali per 12 detik
      if (Date.now() - lastWarnAt > 12000) {
        log.push({
          step: 'warn',
          message: `Poll retry: ${e.message}`,
          at: new Date().toISOString()
        });
        lastWarnAt = Date.now();
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(CFG.pollIntervalMs, remaining));
  }
  const elapsedSec = Math.round((Date.now() - started) / 1000);
  throw new Error(`Inbox timeout — email belum masuk dalam ${elapsedSec}s`);
}

/* ═══════════════════════════════════════════════════════════
   EXTRACT oobCode dari raw email
   ═══════════════════════════════════════════════════════════ */
function extractOobCode(raw) {
  if (!raw || typeof raw !== 'string') return null;

  // Bersihkan quoted-printable, URL-encoding, HTML entities
  let s = raw
    .replace(/=\r?\n/g, '')     // soft line break
    .replace(/=3D/gi, '=')       // encoded =
    .replace(/%3D/gi, '=')       // url-encoded =
    .replace(/&amp;/g, '&');     // HTML entity

  // Coba juga versi percent-decoded
  let sDecoded = s;
  try { sDecoded = decodeURIComponent(s); } catch (_) {}

  for (const text of [s, sDecoded]) {
    // Pola 1: oobCode=TOKEN (paling umum di link Firebase)
    const m1 = text.match(/oobCode=([a-zA-Z0-9_-]{10,})/i);
    if (m1) return m1[1];

    // Pola 2: "oobCode": "TOKEN" atau oobCode: TOKEN (JSON-like)
    const m2 = text.match(/["']?oobCode["']?\s*[:=]\s*["']?([a-zA-Z0-9_-]{20,})["']?/i);
    if (m2) return m2[1];
  }
  return null;
}

/* ═══════════════════════════════════════════════════════════
   POST /api/auto
   ═══════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const push = (step, message) =>
    log.push({ step, message, at: new Date().toISOString() });

  const startedAt = Date.now();
  const deadline  = startedAt + CFG.totalBudgetMs;

  try {
    push('init', `Mulai otomasi (budget ${Math.round(CFG.totalBudgetMs / 1000)}s)`);

    /* ── STEP 1: Buat email sementara ─────────────────────── */
    let account;
    try {
      account = await createMailAccount(log, deadline);
    } catch (e) {
      push('error', e.message);
      return res.json({
        success: false, message: e.message, log,
        durationMs: Date.now() - startedAt
      });
    }

    /* ── STEP 2: Kirim magic link ─────────────────────────── */
    push('link', `Mengirim magic link ke ${account.address}...`);
    let lr;
    try {
      lr = await auth.link(account.address);
    } catch (e) {
      push('error', `auth.link error: ${e.message}`);
      return res.json({
        success: false, message: e.message, log,
        durationMs: Date.now() - startedAt
      });
    }
    if (!lr.ok) {
      const msg = friendlyFirebaseError(lr.why);
      push('error', `Gagal kirim link: ${msg}`);
      return res.json({
        success: false, message: msg, log,
        durationMs: Date.now() - startedAt
      });
    }
    push('link', 'Magic link terkirim');

    /* ── STEP 3: Poll inbox ───────────────────────────────── */
    // Sisakan ~12s untuk verify + premium
    const pollDeadline = Math.min(deadline - 12000, Date.now() + CFG.maxPollMs);
    if (pollDeadline <= Date.now() + 3000) {
      const msg = 'Waktu tidak cukup untuk polling inbox';
      push('error', msg);
      return res.json({
        success: false, message: msg, log,
        durationMs: Date.now() - startedAt
      });
    }

    const pollBudgetSec = Math.round((pollDeadline - Date.now()) / 1000);
    push('poll', `Menunggu email masuk (maks ${pollBudgetSec}s)...`);

    let found;
    try {
      found = await pollInbox(account, pollDeadline, log);
    } catch (e) {
      push('error', e.message);
      return res.json({
        success: false, message: e.message, log,
        durationMs: Date.now() - startedAt
      });
    }

    /* ── STEP 4: Extract oobCode ──────────────────────────── */
    push('extract', 'Mengekstrak link verifikasi dari email...');
    let rawEmail;
    try {
      rawEmail = await account.fetchMessage(found.id);
    } catch (e) {
      const msg = `Gagal ambil isi email: ${e.message}`;
      push('error', msg);
      return res.json({
        success: false, message: msg, log,
        durationMs: Date.now() - startedAt
      });
    }

    const oobCode = extractOobCode(rawEmail);
    if (!oobCode) {
      const preview = (rawEmail || '').slice(0, 200).replace(/\s+/g, ' ');
      push('error', `oobCode tidak ditemukan. Preview: ${preview}`);
      return res.json({
        success: false,
        message: 'Link verifikasi tidak ditemukan di body email',
        log,
        durationMs: Date.now() - startedAt
      });
    }
    push('extract', `oobCode ditemukan: ${oobCode.slice(0, 16)}...`);

    /* ── STEP 5: Verifikasi via Firebase ──────────────────── */
    push('verify', 'Memverifikasi link...');
    const v = await auth.auth(account.address, oobCode);
    if (!v.ok) {
      const msg = friendlyFirebaseError(v.why);
      push('error', `Verifikasi gagal: ${msg}`);
      return res.json({
        success: false, message: msg, log,
        durationMs: Date.now() - startedAt
      });
    }
    push('verify', 'Verifikasi berhasil');

    /* ── STEP 6: Aktifkan premium ─────────────────────────── */
    push('premium', 'Mengaktifkan premium...');
    const premium = await auth.pro(v.id);
    const stats = premium.ok ? incrementStats() : getStats();

    const now = new Date();
    const until = new Date(now);
    until.setFullYear(until.getFullYear() + 1);

    if (premium.ok) {
      push('done', `Premium aktif! (order: ${premium.order})`);
    } else {
      push('warn', `Premium gagal: ${premium.why}`);
    }

    return res.json({
      success: premium.ok,
      message: premium.ok
        ? `Premium aktif untuk ${account.address}`
        : `Login berhasil, tapi aktivasi premium gagal: ${premium.why}`,
      data: {
        stats,
        email: account.address,
        provider: account.provider,
        uid: v.uid,
        orderId: premium.order || null,
        status: premium.ok ? 'ACTIVE' : 'INACTIVE',
        membershipStatus: premium.ok ? 'PREMIUM_ACTIVE' : 'LOGIN_ONLY',
        planName: 'Alight Motion Pro / Member',
        subscriptionType: 'Yearly VIP License',
        activatedAt: now.toISOString(),
        validUntil: until.toLocaleDateString('id-ID', {
          year: 'numeric', month: 'long', day: 'numeric'
        }),
        idToken: v.id,
        refreshToken: v.ref,
        isNewUser: v.baru,
        premiumError: premium.ok ? null : premium.why
      },
      log,
      durationMs: Date.now() - startedAt
    });

  } catch (e) {
    push('error', e.message || String(e));
    return res.status(500).json({
      success: false,
      message: e.message || 'Internal error',
      log,
      durationMs: Date.now() - startedAt
    });
  }
});

module.exports = router;