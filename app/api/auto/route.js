/*
  ╔══════════════════════════════════════════════════════════════════════════╗
  ║  IRGXYMODS — AUTO PREMIUM ENGINE                                         ║
  ║  File        : app/api/auto/route.js                                     ║
  ║  Endpoint    : POST /api/auto                                            ║
  ║  Version     : 23.0.0 — SUPER MAX (3 Provider + Inbox URL Sync)          ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Perbaikan v23 (dari v22):                                               ║
  ║    • Tambah helper buildInboxUrl() untuk frontend inbox link             ║
  ║    • Field baru data.inboxUrl di response (opsional, backward-compat)    ║
  ║    • Frontend #arInboxLink sekarang bisa buka inbox terautentikasi       ║
  ║    • Tidak mengubah field response lama — strict contract maintained     ║
  ║    • Semua perbaikan v22 dipertahankan:                                  ║
  ║      - 3 provider terbukti (receivemail, neverla, mydisposable)          ║
  ║      - collectBodyFromObject() multi-field extraction                    ║
  ║      - Multi-URL detail endpoint fallback                                ║
  ║      - extractOobCode() dengan 6 pola Firebase                           ║
  ║      - Retry adil ketika body ada tapi oobCode belum ketemu              ║
  ╚══════════════════════════════════════════════════════════════════════════╝
*/

'use strict';

const express = require('express');
const crypto  = require('crypto');
const fetch   = require('node-fetch');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 1 — SAFE LOADING LIB LOKAL
   ═══════════════════════════════════════════════════════════════════════════ */
let auth                  = null;
let friendlyFirebaseError = null;
let incrementStats        = null;
let getStats              = null;
let LIB_LOAD_ERROR        = null;

try {
  auth = require('../../../lib/auth');
  ({ friendlyFirebaseError } = require('../../../lib/errors'));
  ({ incrementStats, getStats } = require('../../../lib/stats'));
} catch (error) {
  LIB_LOAD_ERROR = error && error.message ? error.message : String(error);
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 2 — KONFIGURASI (v23)
   ═══════════════════════════════════════════════════════════════════════════ */
function readInt(envKey, defaultValue, min, max) {
  const raw = Number(process.env[envKey]);
  if (!Number.isFinite(raw)) return defaultValue;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

const CONFIG = {
  totalBudgetMs:           readInt('AUTO_TOTAL_BUDGET_MS', 58000, 15000, 290000),
  maxPollPerProviderMs:    readInt('AUTO_POLL_MAX_MS', 22000, 8000, 60000),
  pollIntervalMs:          readInt('AUTO_POLL_INTERVAL_MS', 2500, 1500, 5000),
  fetchTimeoutMs:          readInt('AUTO_FETCH_TIMEOUT_MS', 10000, 3000, 15000),
  reserveAuthMs:           readInt('AUTO_RESERVE_AUTH_MS', 10000, 5000, 20000),
  sendLinkAttempts:        readInt('AUTO_SEND_LINK_ATTEMPTS', 2, 1, 3),
  emptyBodyInlineRetries:  readInt('AUTO_EMPTY_BODY_RETRIES', 3, 1, 5),
  emptyBodyInlineDelayMs:  readInt('AUTO_EMPTY_BODY_RETRY_MS', 4000, 2000, 6000),
  maxBodyAttemptsPerEmail: readInt('AUTO_MAX_BODY_ATTEMPTS', 10, 4, 20),
  minPollBudgetMs:         readInt('AUTO_MIN_POLL_BUDGET_MS', 10000, 5000, 20000),
};

const BASE_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
};

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 3 — UTILITAS UMUM
   ═══════════════════════════════════════════════════════════════════════════ */
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function isoNow() { return new Date().toISOString(); }
function toSeconds(ms) { return Math.round(ms / 1000); }
function hostOf(url) { try { return new URL(url).hostname; } catch (_) { return String(url); } }
function randomName(prefix, len) {
  return prefix + crypto.randomBytes(len).toString('hex').slice(0, len);
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 4 — INBOX URL BUILDER (v23 — new)
   Menghasilkan URL web inbox temp email untuk frontend "Open Inbox →".
   Prioritas: account.inboxUrl → provider map → null (frontend akan hide).
   ═══════════════════════════════════════════════════════════════════════════ */
function buildInboxUrl(provider, address, account) {
  if (account && typeof account.inboxUrl === 'string' && account.inboxUrl) {
    return account.inboxUrl;
  }
  const p = String(provider || '').toLowerCase();
  const e = encodeURIComponent(String(address || ''));
  const inboxMap = {
    // Provider dengan dukungan direct address query param
    'neverla':      `https://mail.neverla.web.id/?address=${e}`,
    'mydisposable': `https://mydisposable.email/?address=${e}`,
    // Provider yang web inbox-nya butuh login/interaksi manual
    'receivemail':  'https://receivemail.dev/',
    'mail.tm':      'https://mail.tm/',
    'mail.gw':      'https://mail.gw/',
    'guerrilla':    'https://www.guerrillamail.com/inbox',
    'maildrop':     `https://maildrop.cc/inbox/${e}`,
    'tempmail.lol': 'https://tempmail.lol/',
    'nenzmail':     'https://nenzmail.com/',
    'tempboxy':     'https://tempboxy.com/',
  };
  return inboxMap[p] || null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 5 — HTTP HELPER
   ═══════════════════════════════════════════════════════════════════════════ */
async function fetchRaw(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs, cookieJar = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) { /* noop */ } }, timeoutMs);
  const headers = { ...(options.headers || {}) };
  if (cookieJar) {
    const cookieHeader = cookieJar.headerValue();
    if (cookieHeader) headers.cookie = cookieHeader;
  }
  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal });
    if (cookieJar) cookieJar.updateFromResponse(response);
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      text: text || '',
    };
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.type === 'aborted')) {
      throw new Error(`Request timeout (${timeoutMs}ms): ${hostOf(url)}`);
    }
    throw new Error(`Network error (${hostOf(url)}): ${(error && error.message) || error}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs, cookieJar = null) {
  const raw = await fetchRaw(url, options, timeoutMs, cookieJar);
  const host = hostOf(url);
  const trimmed = (raw.text || '').trim();

  let parsed = undefined;
  if (trimmed) {
    try { parsed = JSON.parse(trimmed); }
    catch (_) { /* bukan JSON valid */ }
  }

  if (!raw.ok) {
    const detail =
      (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
      (parsed && parsed.message) ||
      trimmed.slice(0, 140).replace(/\s+/g, ' ') ||
      `HTTP ${raw.status}`;
    const error = new Error(`${host} [${raw.status}]: ${String(detail)}`);
    error.status = raw.status;
    throw error;
  }

  if (parsed === undefined) {
    const preview = trimmed.slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(`Invalid JSON from ${host}: "${preview || '<empty>'}"`);
  }

  return parsed;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 6 — EKSTRAKSI BODY MULTI-FIELD (v22+)
   ═══════════════════════════════════════════════════════════════════════════ */
function stripHtmlTags(html) {
  if (!html) return '';
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const BODY_TEXT_KEYS = [
  'body_text', 'textBody', 'text_body', 'bodyText', 'plain', 'plainText',
  'text', 'body', 'content', 'raw', 'snippet', 'preview', 'message',
];
const BODY_HTML_KEYS = [
  'body_html', 'htmlBody', 'html_body', 'bodyHtml', 'html', 'htmlContent',
  'html_content', 'bodyHtmlContent',
];

function collectBodyFromObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return '';
  const parts = [];

  for (const key of BODY_TEXT_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) parts.push(val);
  }
  for (const key of BODY_HTML_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(val);
      const stripped = stripHtmlTags(val);
      if (stripped) parts.push(stripped);
    }
  }

  for (const wrapper of ['data', 'message', 'email', 'mail', 'item', 'result']) {
    if (obj[wrapper] && typeof obj[wrapper] === 'object') {
      const nested = collectBodyFromObject(obj[wrapper], depth + 1);
      if (nested) parts.push(nested);
    }
  }

  return parts.filter(Boolean).join('\n');
}

function isEffectivelyEmpty(body) {
  if (!body) return true;
  const text = String(body).trim();
  if (!text) return true;
  if (/^<pre[^>]*>[\s\S]*<\/pre>$/i.test(text) && stripHtmlTags(text).length === 0) return true;
  if (/^<html>[\s\S]*<body>\s*<\/body>[\s\S]*<\/html>$/i.test(text)) return true;
  const stripped = stripHtmlTags(text);
  if (stripped.length < 20 && /^[\s.…&nbsp;]+$/i.test(stripped)) return true;
  return false;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 7 — ANALISIS & SKOR EMAIL
   ═══════════════════════════════════════════════════════════════════════════ */
const SYSTEM_SENDER_HINTS = [
  'guerrillamail', 'mail.tm', 'mail.gw', 'grabmail', 'catchmail',
  'maildrop', 'dropmail', 'mail.td', 'tempmail.lol', 'neverla',
  'mydisposable', 'emailfake', 'sharklasers', 'grr.la',
  'receivemail', 'tempboxy', 'nenzmail', 'tempmail.ing',
  'emptyinbox', 'phobomail', 'plainlykit',
];

const WELCOME_SUBJECT_PATTERNS = [
  /^welcome\b/i, /selamat datang/i, /thank you for using/i,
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

function analyzeEmail(message) {
  const from    = String(message.from || '').toLowerCase();
  const subject = String(message.subject || '');
  const snippet = String(message.snippet || '');
  const combined = `${subject} ${snippet}`.toLowerCase();

  if (SYSTEM_SENDER_HINTS.some(hint => from.includes(hint))) {
    return { score: -100, reason: `pengirim sistem (${from.slice(0, 40)})` };
  }

  const looksWelcome = WELCOME_SUBJECT_PATTERNS.some(p => p.test(subject) || p.test(snippet));
  const looksVerification = PRIORITY_SUBJECT_PATTERNS.some(p => p.test(subject));
  if (looksWelcome && !looksVerification) {
    return { score: -100, reason: `email welcome (${subject.slice(0, 40)})` };
  }

  let score = 1;
  if (PRIORITY_SENDER_HINTS.some(hint => from.includes(hint))) score += 100;
  if (PRIORITY_SUBJECT_PATTERNS.some(pattern => pattern.test(subject))) score += 80;
  if (/alight|firebase|motion/i.test(combined)) score += 50;

  return { score, reason: score > 1 ? 'kandidat verifikasi' : 'netral' };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 8 — DEKODER & EKSTRAKSI oobCode MULTI-PASS (v22+)
   ═══════════════════════════════════════════════════════════════════════════ */
function decodeQuotedPrintable(input) {
  return String(input)
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 255 ? String.fromCharCode(code) : _;
    });
}
function decodeHtmlEntities(input) {
  return String(input)
    .replace(/&amp;/gi, '&')
    .replace(/&#x3D;/gi, '=')
    .replace(/&#61;/gi, '=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}
function decodeUrlRepeated(input, rounds = 5) {
  let current = String(input);
  for (let i = 0; i < rounds; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch (_) { break; }
  }
  return current;
}
function decodeBase64MimeBlocks(input) {
  const matches = String(input).match(/[A-Za-z0-9+/=\r\n]{80,}/g);
  if (!matches) return '';
  const out = [];
  for (const block of matches) {
    try {
      const clean = block.replace(/[\r\n]/g, '');
      const decoded = Buffer.from(clean, 'base64').toString('utf8');
      if (/oobCode|firebase|alight/i.test(decoded)) out.push(decoded);
    } catch (_) { /* abaikan */ }
  }
  return out.join('\n');
}
function sanitizeOobCode(raw) {
  const cleaned = String(raw).replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length >= 10 ? cleaned : null;
}

function extractOobCode(input) {
  if (!input) return null;
  const base = Array.isArray(input) ? input.join('\n') : String(input);
  const variants = new Set([base]);

  const qp = decodeQuotedPrintable(base);
  variants.add(qp);

  const htmlDecoded = decodeHtmlEntities(qp);
  variants.add(htmlDecoded);

  const unescaped = htmlDecoded
    .replace(/\\\//g, '/')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&');
  variants.add(unescaped);
  variants.add(decodeUrlRepeated(unescaped, 5));
  variants.add(decodeUrlRepeated(base, 5));

  const b64 = decodeBase64MimeBlocks(base);
  if (b64) variants.add(b64);

  for (const text of variants) {
    // 1) oobCode= / oobCode%3D / oobCode%253D
    let match = text.match(/oobCode(?:=|%3D|%253D|%25253D)["']?([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    // 2) JSON "oobCode": "..."
    match = text.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    // 3) mode=signIn&oobCode=...
    match = text.match(/mode=signIn[^"'\s&]*[&?]oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    // 4) Firebase action URL: .../__/auth/action?...oobCode=...
    match = text.match(/action\?[^"'\s]*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    // 5) URL Firebaseapp / web.app penuh
    match = text.match(/https?:\/\/[^\s"']*(?:firebaseapp\.com|web\.app)[^\s"']*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }

    // 6) Pola umum: apiKey=...&oobCode=...
    match = text.match(/apiKey=[^&\s"']+[^\s"']*oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 9 — PROVIDER EMAIL (v23: hanya 3 provider terbukti)
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── 9.1 Receivemail.dev ─────────────────────────────────────────────────── */
async function createReceivemail() {
  const create = await fetchJson('https://receivemail.dev/mailboxes', {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ ttlMinutes: 30 }),
  });
  if (!create || !create.address || !create.secret) {
    throw new Error('receivemail: gagal membuat mailbox');
  }
  const address = create.address;
  const secret = create.secret;
  const authHeaders = { ...BASE_HEADERS, authorization: `Bearer ${secret}` };
  const baseUrl = 'https://receivemail.dev/mailboxes/' + encodeURIComponent(address);

  function normalizeMessage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.id || raw.message_id || raw.received_at || raw.subject;
    if (id == null) return null;
    return {
      id,
      from: raw.from_address || raw.from || raw.sender || '',
      subject: raw.subject || '',
      snippet: raw.snippet || raw.preview || raw.body_text || raw.text || '',
    };
  }

  return {
    provider: 'receivemail',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,

    async listMessages() {
      const data = await fetchJson(`${baseUrl}/messages`, { headers: authHeaders });
      const list = (data && (data.messages || data.data)) || [];
      return list.map(normalizeMessage).filter(Boolean);
    },

    async fetchMessageContent(id) {
      // Coba detail endpoint dulu
      try {
        const detail = await fetchJson(`${baseUrl}/messages/${encodeURIComponent(id)}`, { headers: authHeaders });
        const body = collectBodyFromObject(detail);
        if (!isEffectivelyEmpty(body)) return body;
      } catch (_) { /* fallback ke list */ }

      // Fallback: list endpoint
      try {
        const data = await fetchJson(`${baseUrl}/messages`, { headers: authHeaders });
        const list = (data && (data.messages || data.data)) || [];
        const msg = list.find(m => (m.id || m.message_id || m.received_at || m.subject) === id);
        if (msg) {
          const body = collectBodyFromObject(msg);
          if (!isEffectivelyEmpty(body)) return body;
        }
      } catch (_) { /* noop */ }

      return '';
    },
  };
}

/* ── 9.2 Neverla Mail ────────────────────────────────────────────────────── */
const NEVERLA_API = 'https://mail.neverla.web.id/v1';

async function createNeverlaMail() {
  const domainsResp = await fetchJson(`${NEVERLA_API}/domains`, { headers: BASE_HEADERS });
  const publicDomains = (domainsResp && Array.isArray(domainsResp.public)) ? domainsResp.public : [];
  if (!publicDomains.length) throw new Error('neverla: tidak ada domain publik');
  const domain = publicDomains[0];
  const address = `${randomName('neo', 8)}@${domain}`;

  return {
    provider: 'neverla',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,

    async listMessages() {
      const data = await fetchJson(
        `${NEVERLA_API}/mailbox?address=${encodeURIComponent(address)}`,
        { headers: BASE_HEADERS }
      );
      const messages = (data && Array.isArray(data.messages)) ? data.messages
                     : (data && Array.isArray(data.data)) ? data.data : [];
      return messages.map(msg => ({
        id: msg.id != null ? msg.id : msg.message_id,
        from: msg.from || msg.sender || msg.from_address || '',
        subject: msg.subject || '',
        snippet: msg.snippet || msg.preview || msg.body_text || '',
      })).filter(item => item.id != null);
    },

    async fetchMessageContent(id) {
      const urls = [
        `${NEVERLA_API}/mailbox/message?address=${encodeURIComponent(address)}&id=${encodeURIComponent(id)}`,
        `${NEVERLA_API}/mailbox/messages/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
        `${NEVERLA_API}/message?id=${encodeURIComponent(id)}&address=${encodeURIComponent(address)}`,
      ];

      for (const url of urls) {
        try {
          const data = await fetchJson(url, { headers: BASE_HEADERS });
          const body = collectBodyFromObject(data);
          if (!isEffectivelyEmpty(body)) return body;
        } catch (_) { /* coba url berikutnya */ }
      }

      try {
        const data = await fetchJson(
          `${NEVERLA_API}/mailbox?address=${encodeURIComponent(address)}`,
          { headers: BASE_HEADERS }
        );
        const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
        const msg = messages.find(m => (m.id != null ? m.id : m.message_id) === id);
        if (msg) {
          const body = collectBodyFromObject(msg);
          if (!isEffectivelyEmpty(body)) return body;
        }
      } catch (_) { /* noop */ }

      return '';
    },
  };
}

/* ── 9.3 MyDisposable / brightlanepapers.info ────────────────────────────── */
const MYDISPOSABLE_API = 'https://mydisposable.email/api/v1';

async function createDisposableEmail() {
  const domains = await fetchJson(`${MYDISPOSABLE_API}/domains`, { headers: BASE_HEADERS });
  const domainList = (Array.isArray(domains) ? domains : (domains && domains.domains)) || [];
  const domain = domainList[0] || 'brightlanepapers.info';
  const address = `${randomName('neo', 8)}@${domain}`;

  return {
    provider: 'mydisposable',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,

    async listMessages() {
      const data = await fetchJson(
        `${MYDISPOSABLE_API}/inbox?address=${encodeURIComponent(address)}`,
        { headers: BASE_HEADERS }
      );
      const messages = (data && Array.isArray(data.messages)) ? data.messages
                     : (data && Array.isArray(data.data)) ? data.data : [];
      return messages.map(msg => ({
        id: msg.id != null ? msg.id : msg.message_id,
        from: msg.from || msg.sender || msg.from_email || '',
        subject: msg.subject || '',
        snippet: msg.otpCode || msg.preview || msg.snippet || '',
      })).filter(item => item.id != null);
    },

    async fetchMessageContent(id) {
      const urls = [
        `${MYDISPOSABLE_API}/inbox/message?address=${encodeURIComponent(address)}&id=${encodeURIComponent(id)}`,
        `${MYDISPOSABLE_API}/inbox/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
        `${MYDISPOSABLE_API}/message/${encodeURIComponent(id)}?address=${encodeURIComponent(address)}`,
      ];

      for (const url of urls) {
        try {
          const data = await fetchJson(url, { headers: BASE_HEADERS });
          const body = collectBodyFromObject(data);
          if (!isEffectivelyEmpty(body)) return body;
        } catch (_) { /* coba url berikutnya */ }
      }

      try {
        const data = await fetchJson(
          `${MYDISPOSABLE_API}/inbox?address=${encodeURIComponent(address)}`,
          { headers: BASE_HEADERS }
        );
        const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
        const msg = messages.find(m => (m.id != null ? m.id : m.message_id) === id);
        if (msg) {
          const body = collectBodyFromObject(msg);
          if (!isEffectivelyEmpty(body)) return body;
        }
      } catch (_) { /* noop */ }

      return '';
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 10 — POLLING INBOX (v22+): retry adil untuk body ada tapi no oobCode
   ═══════════════════════════════════════════════════════════════════════════ */
async function pollProvider(account, deadline, state, log) {
  const { seen, bodyAttempts } = state;
  let lastErrorLoggedAt = 0;

  while (Date.now() < deadline) {
    let messages = [];
    try {
      messages = await account.listMessages();
    } catch (error) {
      if (Date.now() - lastErrorLoggedAt > 10000) {
        log.push({ step: 'warn', message: `Poll ${account.provider}: ${error.message}`, at: isoNow() });
        lastErrorLoggedAt = Date.now();
      }
    }

    const candidates = [];
    for (const message of messages) {
      if (!message || message.id == null) continue;
      const key = `${account.provider}:${message.id}`;
      if (seen.has(key)) continue;

      const analysis = analyzeEmail(message);
      if (analysis.score < 0) {
        seen.add(key);
        log.push({
          step: 'poll',
          message: `Skip "${String(message.subject || '?').slice(0, 55)}" — ${analysis.reason}`,
          at: isoNow(),
        });
        continue;
      }
      candidates.push({ message, analysis });
    }

    candidates.sort((a, b) => b.analysis.score - a.analysis.score);

    for (const { message, analysis } of candidates) {
      const key = `${account.provider}:${message.id}`;
      const attempts = bodyAttempts.get(key) || 0;

      log.push({
        step: 'poll',
        message: `Kandidat (score ${analysis.score}${attempts ? `, attempt ${attempts}` : ''}): "${String(message.subject || '?').slice(0, 55)}"`,
        at: isoNow(),
      });

      let body = '';
      try {
        body = await account.fetchMessageContent(message.id, message.downloadUrl, message);
      } catch (error) {
        log.push({ step: 'warn', message: `Fetch msg ${message.id}: ${error.message}`, at: isoNow() });
        bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
        continue;
      }

      // Body kosong → inline retry agresif
      if (isEffectivelyEmpty(body)) {
        for (let retry = 1; retry <= CONFIG.emptyBodyInlineRetries; retry++) {
          if (Date.now() >= deadline) break;
          bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
          log.push({
            step: 'warn',
            message: `Body kosong (${retry}/${CONFIG.emptyBodyInlineRetries}), retry fetch dalam ${CONFIG.emptyBodyInlineDelayMs}ms`,
            at: isoNow(),
          });
          await sleep(CONFIG.emptyBodyInlineDelayMs);
          try {
            body = await account.fetchMessageContent(message.id, message.downloadUrl, message);
          } catch (_) { /* abaikan */ }
          if (!isEffectivelyEmpty(body)) break;
        }
      }

      if (isEffectivelyEmpty(body)) {
        const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
        bodyAttempts.set(key, totalAttempts);
        const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);

        if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
          log.push({
            step: 'warn',
            message: `Body tetap kosong (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview || '<empty>'}. Akan dicoba lagi.`,
            at: isoNow(),
          });
          continue;
        }

        seen.add(key);
        log.push({
          step: 'warn',
          message: `Body tetap kosong setelah ${totalAttempts} percobaan. Preview: ${preview || '<empty>'}. Menyerah untuk email ini.`,
          at: isoNow(),
        });
        continue;
      }

      // Body ADA → coba ekstrak oobCode
      const oobCode = extractOobCode(body);
      if (oobCode) {
        seen.add(key);
        log.push({
          step: 'extract',
          message: `oobCode ditemukan via ${account.provider}: ${oobCode.slice(0, 14)}...`,
          at: isoNow(),
        });
        return { oobCode, message, account };
      }

      // Body ADA tapi oobCode belum ketemu → retry, jangan langsung seen
      const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
      bodyAttempts.set(key, totalAttempts);
      const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);

      if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
        log.push({
          step: 'warn',
          message: `Body ada tapi oobCode belum ditemukan (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview}. Akan dicoba lagi.`,
          at: isoNow(),
        });
        continue;
      }

      seen.add(key);
      log.push({
        step: 'warn',
        message: `Tidak ada oobCode setelah ${totalAttempts} percobaan. Preview: ${preview}. Menyerah untuk email ini.`,
        at: isoNow(),
      });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = account.pollIntervalMs || CONFIG.pollIntervalMs;
    await sleep(Math.min(interval, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 11 — HANDLER UTAMA POST /api/auto (v23)
   ═══════════════════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const pushLog = (step, message) => log.push({ step, message, at: isoNow() });

  const startedAt = Date.now();
  const deadline = startedAt + CONFIG.totalBudgetMs;

  if (LIB_LOAD_ERROR) {
    return res.status(500).json({
      success: false,
      message: `Modul lib gagal dimuat: ${LIB_LOAD_ERROR}. Pastikan lib/auth.js, lib/errors.js, lib/stats.js sudah di-rename.`,
      log: [],
      durationMs: 0,
    });
  }

  try {
    pushLog(
      'init',
      `Auto mode v23 (3 provider terbukti) dimulai (budget ${toSeconds(CONFIG.totalBudgetMs)}s, poll max ${toSeconds(CONFIG.maxPollPerProviderMs)}s/provider)`
    );

    // v23: 3 provider terbukti menerima email Alight Creative (lihat log v21–v22)
    const providers = [
      { name: 'receivemail',  create: () => createReceivemail() },
      { name: 'neverla',      create: () => createNeverlaMail() },
      { name: 'mydisposable', create: () => createDisposableEmail() },
    ];

    const state = { seen: new Set(), bodyAttempts: new Map() };
    let found = null;

    for (let i = 0; i < providers.length; i++) {
      const provider = providers[i];
      const remainingProviders = providers.length - i;

      const budgetLeft = deadline - Date.now() - CONFIG.reserveAuthMs;
      if (budgetLeft < 5000) {
        pushLog('warn', `Budget tidak cukup untuk ${provider.name} (sisa ${toSeconds(budgetLeft)}s)`);
        break;
      }

      pushLog('init', `[${i + 1}/${providers.length}] Mencoba ${provider.name} (sisa ${toSeconds(budgetLeft)}s)`);

      let account = null;
      try {
        account = await provider.create();
        pushLog('email', `Email siap (${provider.name}): ${account.address}`);
      } catch (error) {
        pushLog('warn', `${provider.name} gagal buat email: ${error.message}`);
        continue;
      }

      let linkSent = false;
      for (let attempt = 1; attempt <= CONFIG.sendLinkAttempts; attempt++) {
        if (deadline - Date.now() - CONFIG.reserveAuthMs < 3000) {
          pushLog('warn', 'Budget habis sebelum mengirim magic link');
          break;
        }
        try {
          const result = await auth.link(account.address);
          if (result && result.ok) {
            linkSent = true;
            pushLog('link', `Magic link terkirim${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
            break;
          }
          pushLog(
            'warn',
            `${provider.name} link attempt ${attempt} ditolak: ${friendlyFirebaseError((result && result.why) || 'unknown')}`
          );
        } catch (error) {
          pushLog('warn', `${provider.name} link attempt ${attempt} error: ${error.message}`);
        }
        if (attempt < CONFIG.sendLinkAttempts) await sleep(800);
      }

      if (!linkSent) continue;

      const grace = 1500;
      pushLog('poll', `Menunggu ${grace}ms untuk antrean Firebase...`);
      await sleep(grace);

      const timeLeft = Math.max(0, deadline - Date.now() - CONFIG.reserveAuthMs);
      const weighted = Math.floor(timeLeft / remainingProviders);
      const pollBudget = Math.min(
        CONFIG.maxPollPerProviderMs,
        Math.max(account.minPollBudgetMs || CONFIG.minPollBudgetMs, weighted)
      );
      const pollDeadline = Math.min(deadline - CONFIG.reserveAuthMs, Date.now() + pollBudget);

      pushLog('poll', `Menunggu email (${toSeconds(pollBudget)}s, ${provider.name})...`);

      try {
        found = await pollProvider(account, pollDeadline, state, log);
      } catch (error) {
        pushLog('warn', `Poll ${provider.name} error: ${error.message}`);
        found = null;
      }

      if (found) break;
      pushLog('warn', `${provider.name}: email verifikasi tidak masuk dalam ${toSeconds(pollBudget)}s`);
    }

    if (!found) {
      const elapsed = toSeconds(Date.now() - startedAt);
      const msg = `Email verifikasi tidak diterima dari semua provider dalam ${elapsed}s. Coba lagi, naikkan AUTO_TOTAL_BUDGET_MS, atau gunakan Manual Mode.`;
      pushLog('error', msg);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    const finalEmail = found.account.address;
    const finalProvider = found.account.provider;

    pushLog('verify', `Memverifikasi oobCode (${found.oobCode.slice(0, 12)}...)`);

    let verification = null;
    try {
      verification = await auth.auth(finalEmail, found.oobCode);
    } catch (error) {
      pushLog('error', `auth.auth exception: ${error.message}`);
      return res.json({ success: false, message: error.message, log, durationMs: Date.now() - startedAt });
    }

    if (!verification || !verification.ok) {
      const msg = friendlyFirebaseError((verification && verification.why) || 'verifikasi gagal');
      pushLog('error', `Verifikasi gagal: ${msg}`);
      return res.json({ success: false, message: msg, log, durationMs: Date.now() - startedAt });
    }

    pushLog('verify', 'Verifikasi berhasil');
    pushLog('premium', 'Mengaktifkan premium...');

    let premium;
    try {
      premium = await auth.pro(verification.id);
    } catch (error) {
      premium = { ok: false, why: error.message || 'auth.pro exception', order: null };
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

    if (premium.ok) pushLog('done', `Premium aktif! order: ${premium.order}`);
    else pushLog('warn', `Login berhasil, aktivasi premium gagal: ${premium.why}`);

    // v23: inbox URL untuk frontend banner
    const inboxUrl = buildInboxUrl(finalProvider, finalEmail, found.account);

    return res.json({
      success: Boolean(premium.ok),
      message: premium.ok
        ? `Premium aktif untuk ${finalEmail} (via ${finalProvider})`
        : `Login berhasil, tapi aktivasi premium gagal: ${premium.why}`,
      data: {
        stats,
        email: finalEmail,
        provider: finalProvider,
        inboxUrl,                                                     // ← v23 NEW
        uid: verification.uid,
        orderId: premium.order || null,
        status: premium.ok ? 'ACTIVE' : 'INACTIVE',
        membershipStatus: premium.ok ? 'PREMIUM_ACTIVE' : 'LOGIN_ONLY',
        planName: 'Alight Motion Pro / Member',
        subscriptionType: 'Yearly VIP License',
        activatedAt: now.toISOString(),
        validUntil: until.toLocaleDateString('id-ID', {
          year: 'numeric', month: 'long', day: 'numeric',
        }),
        idToken: verification.id,
        refreshToken: verification.ref,
        isNewUser: verification.baru,
        premiumError: premium.ok ? null : premium.why,
      },
      log,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    pushLog('error', (error && error.message) || String(error));
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: (error && error.message) || 'Internal error',
        log,
        durationMs: Date.now() - startedAt,
      });
    }
  }
});

module.exports = router;