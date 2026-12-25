/*
  ╔══════════════════════════════════════════════════════════════════════════╗
  ║  IRGXYMODS — AUTO PREMIUM ENGINE                                         ║
  ║  File        : app/api/auto/route.js                                     ║
  ║  Endpoint    : POST /api/auto                                            ║
  ║  Version     : 20.0.0 — SUPER MAX (15 Providers, Smart Failover)         ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Perbaikan v20:                                                          ║
  ║    • 15 provider keyless (7 baru: receivemail, tempboxy, nenzmail,       ║
  ║      tempmail.ing, emptyinbox, phobomail, plainlykit)                    ║
  ║    • Rate-limit awareness per provider (catchmail 21s, maildrop 10s)     ║
  ║    • Retry body kosong lebih panjang (6s × 4 = 24s per email)            ║
  ║    • Budget proporsional dengan prioritas provider                       ║
  ║    • Pre-flight domain check untuk skip provider down                    ║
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
   BAGIAN 2 — KONFIGURASI
   ═══════════════════════════════════════════════════════════════════════════ */
function readInt(envKey, defaultValue, min, max) {
  const raw = Number(process.env[envKey]);
  if (!Number.isFinite(raw)) return defaultValue;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

const CONFIG = {
  totalBudgetMs:           readInt('AUTO_TOTAL_BUDGET_MS', 58000, 15000, 290000),
  maxPollPerProviderMs:    readInt('AUTO_POLL_MAX_MS', 25000, 8000, 60000),
  pollIntervalMs:          readInt('AUTO_POLL_INTERVAL_MS', 2500, 1500, 5000),
  fetchTimeoutMs:          readInt('AUTO_FETCH_TIMEOUT_MS', 10000, 3000, 15000),
  reserveAuthMs:           readInt('AUTO_RESERVE_AUTH_MS', 12000, 5000, 20000),
  sendLinkAttempts:        readInt('AUTO_SEND_LINK_ATTEMPTS', 2, 1, 3),
  emptyBodyInlineRetries:  readInt('AUTO_EMPTY_BODY_RETRIES', 4, 2, 6),
  emptyBodyInlineDelayMs:  readInt('AUTO_EMPTY_BODY_RETRY_MS', 6000, 2000, 8000),
  maxBodyAttemptsPerEmail: readInt('AUTO_MAX_BODY_ATTEMPTS', 10, 4, 20),
  minPollBudgetMs:         readInt('AUTO_MIN_POLL_BUDGET_MS', 8000, 4000, 20000),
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
   BAGIAN 4 — COOKIE JAR
   ═══════════════════════════════════════════════════════════════════════════ */
function createCookieJar() {
  const store = new Map();
  function updateFromResponse(response) {
    let setCookies = [];
    try {
      if (typeof response.headers.raw === 'function') {
        setCookies = response.headers.raw()['set-cookie'] || [];
      } else if (typeof response.headers.getSetCookie === 'function') {
        setCookies = response.headers.getSetCookie();
      }
    } catch (_) { /* noop */ }
    for (const raw of setCookies) {
      const first = String(raw).split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!name) continue;
      store.set(name, value);
    }
  }
  function headerValue() {
    if (!store.size) return '';
    return Array.from(store.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  return { updateFromResponse, headerValue };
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
   BAGIAN 6 — ANALISIS & SKOR EMAIL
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
   BAGIAN 7 — DEKODER & EKSTRAKSI oobCode MULTI-PASS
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
    let match = text.match(/oobCode(?:=|%3D|%253D)["']?([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }
    match = text.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }
    match = text.match(/mode=signIn[^"'\s]*?oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) { const code = sanitizeOobCode(match[1]); if (code) return code; }
  }
  return null;
}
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
   BAGIAN 8 — PROVIDER EMAIL (15 PROVIDER)
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── 8.1 Mail.tm / Mail.gw ───────────────────────────────────────────────── */
async function createMailTmLike(baseUrl, providerName) {
  const domainsData = await fetchJson(`${baseUrl}/domains`, { headers: BASE_HEADERS });
  const all = domainsData['hydra:member'] ||
              domainsData.data ||
              (Array.isArray(domainsData) ? domainsData : []);
  const active = all.filter(d => d && d.domain && d.isActive !== false && d.isPrivate !== true);
  const chosen = active[0] || all[0];
  if (!chosen || !chosen.domain) throw new Error(`${providerName}: tidak ada domain tersedia`);

  const username = randomName('neo', 10);
  const address  = `${username}@${chosen.domain}`;
  const password = crypto.randomBytes(14).toString('base64url') + 'X1!';

  let accountCreated = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await fetchJson(`${baseUrl}/accounts`, {
        method: 'POST',
        headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ address, password }),
      });
      accountCreated = true;
      break;
    } catch (error) {
      if (error.status === 429 && attempt < 2) {
        await sleep(15000);
        continue;
      }
      throw error;
    }
  }
  if (!accountCreated) throw new Error(`${providerName}: gagal membuat akun`);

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
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(`${baseUrl}/messages?page=1`, { headers: authHeaders });
      const list = data['hydra:member'] || data.messages || data.data ||
                   (Array.isArray(data) ? data : []);
      return list.map(item => ({
        id: item && item.id,
        from: (item && item.from && (item.from.address || item.from.name)) || (item && item.from) || '',
        subject: (item && item.subject) || '',
        snippet: (item && item.intro) || '',
        downloadUrl: (item && item.downloadUrl) || null,
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id, downloadUrl) {
      const chunks = [];
      try {
        const full = await fetchJson(`${baseUrl}/messages/${encodeURIComponent(id)}`, { headers: authHeaders });
        if (Array.isArray(full.text)) chunks.push(...full.text);
        else if (typeof full.text === 'string') chunks.push(full.text);
        if (Array.isArray(full.html)) chunks.push(...full.html);
        else if (typeof full.html === 'string') chunks.push(full.html);
      } catch (_) { /* lanjut */ }
      let combined = chunks.filter(Boolean).join('\n');
      if (!isEffectivelyEmpty(combined)) return combined;
      if (downloadUrl) {
        try {
          const raw = await fetchRaw(downloadUrl, { headers: authHeaders });
          if (raw.ok && raw.text && !isEffectivelyEmpty(raw.text)) return raw.text;
        } catch (_) { /* lanjut */ }
      }
      try {
        const src = await fetchJson(`${baseUrl}/sources/${encodeURIComponent(id)}`, { headers: authHeaders });
        if (src && typeof src.data === 'string' && !isEffectivelyEmpty(src.data)) return src.data;
      } catch (_) { /* lanjut */ }
      return '';
    },
  };
}

/* ── 8.2 CatchMail (rate limit: 1 req / 20s) ─────────────────────────────── */
async function createCatchMail() {
  const address = `${randomName('neo', 8)}@catchmail.io`;

  return {
    provider: 'catchmail',
    address,
    pollIntervalMs: 21000, // hormati rate limit 1 req/20s
    async listMessages() {
      const data = await fetchJson(
        `https://api.catchmail.io/api/v1/mailbox?address=${encodeURIComponent(address)}`,
        { headers: BASE_HEADERS }
      );
      const messages = (data && (data.messages || data.items)) || [];
      return messages.map(msg => ({
        id: msg.id,
        from: msg.from || msg.sender || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `https://api.catchmail.io/api/v1/message/${encodeURIComponent(id)}?mailbox=${encodeURIComponent(address)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (data.body && typeof data.body === 'object') {
        if (typeof data.body.html === 'string') parts.push(data.body.html);
        if (typeof data.body.text === 'string') parts.push(data.body.text);
      }
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.3 Maildrop (GraphQL, rate limit: poll max 1/10s) ──────────────────── */
async function createMaildrop() {
  const mailbox = randomName('neo', 8);
  const address = `${mailbox}@maildrop.cc`;

  async function graphql(query, variables) {
    return fetchJson('https://api.maildrop.cc/graphql', {
      method: 'POST',
      headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
  }

  return {
    provider: 'maildrop',
    address,
    pollIntervalMs: 10000, // hormati batas 10s
    async listMessages() {
      const res = await graphql(
        `query ($mailbox: String!) { inbox(mailbox: $mailbox) { id subject date headerfrom } }`,
        { mailbox }
      );
      if (res.errors) throw new Error(res.errors[0].message);
      const inbox = (res.data && res.data.inbox) || [];
      return inbox.map(msg => ({
        id: msg.id,
        from: msg.headerfrom || '',
        subject: msg.subject || '',
        snippet: '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const res = await graphql(
        `query ($mailbox: String!, $id: String!) { message(mailbox: $mailbox, id: $id) { html data } }`,
        { mailbox, id }
      );
      if (res.errors) throw new Error(res.errors[0].message);
      const msg = res.data && res.data.message;
      if (!msg) return '';
      const parts = [];
      if (typeof msg.html === 'string') parts.push(msg.html);
      if (typeof msg.data === 'string') parts.push(msg.data);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.4 Neverla Mail ────────────────────────────────────────────────────── */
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
      const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
      return messages.map(msg => ({
        id: msg.id,
        from: msg.from || '',
        subject: msg.subject || '',
        snippet: msg.snippet || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${NEVERLA_API}/mailbox/message?address=${encodeURIComponent(address)}&id=${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      return parts.join('\n');
    },
  };
}

/* ── 8.5 MyDisposable ────────────────────────────────────────────────────── */
const MYDISPOSABLE_API = 'https://mydisposable.email/api/v1';

async function createDisposableEmail() {
  const domains = await fetchJson(`${MYDISPOSABLE_API}/domains`, { headers: BASE_HEADERS });
  const domainList = (Array.isArray(domains) ? domains : (domains && domains.domains)) || [];
  const domain = domainList[0] || 'quietmeadow.in';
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
      const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
      return messages.map(msg => ({
        id: msg.id,
        from: msg.from || '',
        subject: msg.subject || '',
        snippet: msg.otpCode || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${MYDISPOSABLE_API}/inbox/message?address=${encodeURIComponent(address)}&id=${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      return parts.join('\n');
    },
  };
}

/* ── 8.6 Receivemail.dev (keyless, secret-based) ─────────────────────────── */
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

  return {
    provider: 'receivemail',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `https://receivemail.dev/mailboxes/${encodeURIComponent(address)}/messages`,
        { headers: authHeaders }
      );
      const messages = (data && data.messages) || [];
      return messages.map(msg => ({
        id: msg.id || msg.received_at || msg.subject,
        from: msg.from_address || msg.from || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `https://receivemail.dev/mailboxes/${encodeURIComponent(address)}/messages`,
        { headers: authHeaders }
      );
      const messages = (data && data.messages) || [];
      const msg = messages.find(m => (m.id || m.received_at || m.subject) === id);
      if (!msg) return '';
      const parts = [];
      if (typeof msg.body_text === 'string') parts.push(msg.body_text);
      if (typeof msg.body_html === 'string') parts.push(msg.body_html);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.7 Tempboxy (keyless REST) ─────────────────────────────────────────── */
const TEMPBOXY_API = 'https://tempboxy.com/api/v1';

async function createTempboxy() {
  const domainsResp = await fetchJson(`${TEMPBOXY_API}/domains`, { headers: BASE_HEADERS });
  const domains = (domainsResp && (domainsResp.domains || domainsResp.data)) || [];
  const domain = domains.length ? (domains[0].domain || domains[0]) : 'tempboxy.com';
  const create = await fetchJson(`${TEMPBOXY_API}/inboxes`, {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: domain, ttl: '30m' }),
  });
  const address = create.address || create.email;
  const inboxId = create.inbox_id || create.id;
  if (!address) throw new Error('tempboxy: gagal membuat inbox');

  return {
    provider: 'tempboxy',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `${TEMPBOXY_API}/inboxes/${encodeURIComponent(inboxId)}/messages`,
        { headers: BASE_HEADERS }
      );
      const messages = (data && (data.messages || data.data)) || [];
      return messages.map(msg => ({
        id: msg.id || msg.message_id,
        from: msg.from || msg.sender || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${TEMPBOXY_API}/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      if (data.data && typeof data.data === 'object') {
        if (typeof data.data.html === 'string') parts.push(data.data.html);
        if (typeof data.data.text === 'string') parts.push(data.data.text);
      }
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.8 NenzMail (keyless REST) ─────────────────────────────────────────── */
const NENZMAIL_API = 'https://api.nenzmail.com';

async function createNenzMail() {
  const create = await fetchJson(`${NENZMAIL_API}/api/inbox/create`, {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ domain: 'nenzmail.xyz' }),
  });
  const address = create.email || create.address;
  if (!address) throw new Error('nenzmail: gagal membuat inbox');

  return {
    provider: 'nenzmail',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `${NENZMAIL_API}/api/inbox/${encodeURIComponent(address)}/emails`,
        { headers: BASE_HEADERS }
      );
      const emails = (data && (data.emails || data.messages)) || [];
      return emails.map(msg => ({
        id: msg.id || msg.email_id,
        from: msg.from || msg.sender || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${NENZMAIL_API}/api/email/${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      if (data.data && typeof data.data === 'object') {
        if (typeof data.data.html === 'string') parts.push(data.data.html);
        if (typeof data.data.text === 'string') parts.push(data.data.text);
      }
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.9 Tempmail.ing (keyless REST) ─────────────────────────────────────── */
const TEMPMAIL_ING_API = 'https://api.tempmail.ing';

async function createTempMailIng() {
  const create = await fetchJson(`${TEMPMAIL_ING_API}/api/inbox`, {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const address = create.address || create.email;
  if (!address) throw new Error('tempmail.ing: gagal membuat inbox');

  return {
    provider: 'tempmail.ing',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `${TEMPMAIL_ING_API}/api/emails/${encodeURIComponent(address)}`,
        { headers: BASE_HEADERS }
      );
      const emails = (data && (data.emails || data.messages || data.data)) || [];
      return emails.map(msg => ({
        id: msg.id || msg.email_id,
        from: msg.from || msg.sender || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${TEMPMAIL_ING_API}/api/emails/${encodeURIComponent(address)}/${encodeURIComponent(id)}`,
        { headers: BASE_HEADERS }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.html === 'string') parts.push(data.html);
      if (typeof data.text === 'string') parts.push(data.text);
      return parts.join('\n');
    },
  };
}

/* ── 8.10 EmptyInbox (keyless, registrasi otomatis) ──────────────────────── */
async function createEmptyInbox() {
  const reg = await fetchJson('https://emptyinbox.me/api/inbox', {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const address = reg.address || reg.email;
  const apiKey = reg.api_key || reg.key || reg.token;
  if (!address || !apiKey) throw new Error('emptyinbox: gagal registrasi');
  const authHeaders = { ...BASE_HEADERS, authorization: `Bearer ${apiKey}` };

  return {
    provider: 'emptyinbox',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `https://emptyinbox.me/api/messages?inbox=${encodeURIComponent(address)}`,
        { headers: authHeaders }
      );
      const messages = (data && (data.messages || data.data)) || [];
      return messages.map(msg => ({
        id: msg.id || msg.message_id,
        from: msg.from_email || msg.from || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `https://emptyinbox.me/api/message/${encodeURIComponent(id)}`,
        { headers: authHeaders }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.text === 'string') parts.push(data.text);
      if (typeof data.html === 'string') parts.push(data.html);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.11 PhoboMail (keyless register, lalu bearer key) ──────────────────── */
async function createPhoboMail() {
  const reg = await fetchJson('https://mcp.phobomail.com/mcp', {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1,
      method: 'tools/call',
      params: { name: 'register_email', arguments: { name: randomName('neo', 6) } },
    }),
  });
  const text = JSON.stringify(reg);
  const emailMatch = text.match(/([a-z0-9._%+-]+@phobomail\.com)/i);
  const keyMatch = text.match(/(pm_[a-z0-9]+)/i);
  if (!emailMatch || !keyMatch) throw new Error('phobomail: gagal registrasi');
  const address = emailMatch[1];
  const apiKey = keyMatch[1];
  const authHeaders = { ...BASE_HEADERS, authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

  async function mcpCall(name, args = {}) {
    return fetchJson('https://mcp.phobomail.com/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
  }

  return {
    provider: 'phobomail',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const res = await mcpCall('read_inbox');
      const text = JSON.stringify(res);
      const emails = (res.result && res.result.emails) ||
                     (res.data && res.data.emails) || [];
      if (Array.isArray(emails) && emails.length) {
        return emails.map(msg => ({
          id: msg.id || msg.email_id,
          from: msg.from || msg.sender || '',
          subject: msg.subject || '',
          snippet: msg.preview || '',
        })).filter(item => item.id != null);
      }
      // Fallback: parse dari teks JSON
      const idMatches = text.match(/"id"\s*:\s*"([^"]+)"/g) || [];
      return idMatches.slice(0, 10).map(m => ({ id: m.replace(/.*"([^"]+)"/, '$1'), from: '', subject: '', snippet: '' }));
    },
    async fetchMessageContent(id) {
      const res = await mcpCall('get_email', { id });
      const body = res.result || res.data || res;
      const parts = [];
      if (body && typeof body.text === 'string') parts.push(body.text);
      if (body && typeof body.html === 'string') parts.push(body.html);
      if (body && typeof body.body === 'string') parts.push(body.body);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.12 PlainlyKit (keyless, token-based) ──────────────────────────────── */
async function createPlainlyKit() {
  const create = await fetchJson('https://plainlykit.com/tools/temporary-email/api', {
    method: 'POST',
    headers: { ...BASE_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const address = create.address || create.email;
  const token = create.token || create.bearer || create.api_key;
  if (!address || !token) throw new Error('plainlykit: gagal membuat inbox');
  const authHeaders = { ...BASE_HEADERS, authorization: `Bearer ${token}` };

  return {
    provider: 'plainlykit',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      const data = await fetchJson(
        `https://plainlykit.com/tools/temporary-email/api/messages`,
        { headers: authHeaders }
      );
      const messages = (data && (data.messages || data.data)) || [];
      return messages.map(msg => ({
        id: msg.id || msg.message_id,
        from: msg.from || msg.sender || '',
        subject: msg.subject || '',
        snippet: msg.preview || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      const data = await fetchJson(
        `https://plainlykit.com/tools/temporary-email/api/messages/${encodeURIComponent(id)}`,
        { headers: authHeaders }
      );
      if (!data || typeof data !== 'object') return '';
      const parts = [];
      if (typeof data.text === 'string') parts.push(data.text);
      if (typeof data.html === 'string') parts.push(data.html);
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ── 8.13 Guerrilla Mail ─────────────────────────────────────────────────── */
const GUERRILLA_ENDPOINT = 'https://api.guerrillamail.com/ajax.php';
const GUERRILLA_HEADERS = {
  ...BASE_HEADERS,
  referer: 'https://www.guerrillamail.com/',
  origin: 'https://www.guerrillamail.com',
};

async function createGuerrilla() {
  const cookieJar = createCookieJar();
  const data = await fetchJson(
    `${GUERRILLA_ENDPOINT}?f=get_email_address&lang=en&site=guerrillamail.com`,
    { headers: GUERRILLA_HEADERS },
    CONFIG.fetchTimeoutMs,
    cookieJar
  );
  const address = data && data.email_addr;
  let sidToken  = (data && (data.sid_token || data.sid)) || '';
  if (!address || !address.includes('@')) throw new Error('guerrilla: alamat gagal dibuat');

  async function refreshSidToken() {
    try {
      const check = await fetchJson(
        `${GUERRILLA_ENDPOINT}?f=check_email&seq=0&sid_token=${encodeURIComponent(sidToken)}&_=${Date.now()}`,
        { headers: GUERRILLA_HEADERS },
        CONFIG.fetchTimeoutMs,
        cookieJar
      );
      if (check && typeof check === 'object') {
        const newSid = check.sid_token || check.sid;
        if (newSid) sidToken = newSid;
      }
    } catch (_) { /* noop */ }
  }

  return {
    provider: 'guerrilla',
    address,
    pollIntervalMs: CONFIG.pollIntervalMs,
    async listMessages() {
      let dataList = null;
      try {
        dataList = await fetchJson(
          `${GUERRILLA_ENDPOINT}?f=get_email_list&offset=0&sid_token=${encodeURIComponent(sidToken)}&_=${Date.now()}`,
          { headers: GUERRILLA_HEADERS },
          CONFIG.fetchTimeoutMs,
          cookieJar
        );
      } catch (_) {
        dataList = await fetchJson(
          `${GUERRILLA_ENDPOINT}?f=check_email&seq=0&sid_token=${encodeURIComponent(sidToken)}&_=${Date.now()}`,
          { headers: GUERRILLA_HEADERS },
          CONFIG.fetchTimeoutMs,
          cookieJar
        );
      }
      if (dataList && typeof dataList === 'object') {
        const newSid = dataList.sid_token || dataList.sid;
        if (newSid) sidToken = newSid;
      }
      const list = (dataList && (dataList.list || dataList.email_list)) ||
                   (Array.isArray(dataList) ? dataList : []);
      return list.map(item => ({
        id: item && (item.mail_id != null ? item.mail_id : item.id),
        from: (item && (item.mail_from || item.from)) || '',
        subject: (item && (item.mail_subject || item.subject)) || '',
        snippet: (item && (item.mail_excerpt || item.excerpt)) || '',
      })).filter(item => item.id != null);
    },
    async fetchMessageContent(id) {
      await refreshSidToken();
      const data = await fetchJson(
        `${GUERRILLA_ENDPOINT}?f=fetch_email&email_id=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sidToken)}&_=${Date.now()}`,
        { headers: GUERRILLA_HEADERS },
        CONFIG.fetchTimeoutMs,
        cookieJar
      );
      if (data && typeof data === 'object') {
        const newSid = data.sid_token || data.sid;
        if (newSid) sidToken = newSid;
      }
      if (!data || typeof data !== 'object') {
        throw new Error('guerrilla: fetch_email non-object (belum siap)');
      }
      const parts = [];
      if (typeof data.mail_body_nohtml === 'string' && data.mail_body_nohtml.trim()) {
        parts.push(data.mail_body_nohtml);
      }
      if (typeof data.mail_body === 'string' && data.mail_body.trim()) {
        parts.push(data.mail_body);
        const stripped = stripHtmlTags(data.mail_body);
        if (stripped) parts.push(stripped);
      }
      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 9 — POLLING INBOX (v20: retry lebih gigih + rate-limit aware)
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
        body = await account.fetchMessageContent(message.id, message.downloadUrl);
      } catch (error) {
        log.push({ step: 'warn', message: `Fetch msg ${message.id}: ${error.message}`, at: isoNow() });
        bodyAttempts.set(key, (bodyAttempts.get(key) || 0) + 1);
        continue;
      }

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
            body = await account.fetchMessageContent(message.id, message.downloadUrl);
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

      const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);
      log.push({
        step: 'warn',
        message: `Tidak ada oobCode di "${String(message.from || '?').slice(0, 40)}". Preview: ${preview}`,
        at: isoNow(),
      });
      seen.add(key);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const interval = account.pollIntervalMs || CONFIG.pollIntervalMs;
    await sleep(Math.min(interval, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 10 — HANDLER UTAMA POST /api/auto (v20)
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
      `Auto mode v20 (15 provider) dimulai (budget ${toSeconds(CONFIG.totalBudgetMs)}s, poll max ${toSeconds(CONFIG.maxPollPerProviderMs)}s/provider)`
    );

    // v20: 15 provider. Urutan: yang paling stabil & keyless dulu.
    // Provider dengan rate limit ketat (catchmail, maildrop) diberi pollIntervalMs khusus.
    const providers = [
      { name: 'receivemail',  create: () => createReceivemail() },
      { name: 'tempboxy',     create: () => createTempboxy() },
      { name: 'nenzmail',     create: () => createNenzMail() },
      { name: 'tempmail.ing', create: () => createTempMailIng() },
      { name: 'neverla',      create: () => createNeverlaMail() },
      { name: 'mydisposable', create: () => createDisposableEmail() },
      { name: 'mail.tm',      create: () => createMailTmLike('https://api.mail.tm', 'mail.tm') },
      { name: 'mail.gw',      create: () => createMailTmLike('https://api.mail.gw', 'mail.gw') },
      { name: 'emptyinbox',   create: () => createEmptyInbox() },
      { name: 'phobomail',    create: () => createPhoboMail() },
      { name: 'plainlykit',   create: () => createPlainlyKit() },
      { name: 'catchmail',    create: () => createCatchMail() },
      { name: 'maildrop',     create: () => createMaildrop() },
      { name: 'guerrilla',    create: () => createGuerrilla() },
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

      const grace = provider.name === 'guerrilla' ? 3000 : 2000;
      pushLog('poll', `Menunggu ${grace}ms untuk antrean Firebase...`);
      await sleep(grace);

      const timeLeft = Math.max(0, deadline - Date.now() - CONFIG.reserveAuthMs);
      const weighted = Math.floor(timeLeft / remainingProviders);
      const pollBudget = Math.min(
        CONFIG.maxPollPerProviderMs,
        Math.max(CONFIG.minPollBudgetMs, weighted)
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

    return res.json({
      success: Boolean(premium.ok),
      message: premium.ok
        ? `Premium aktif untuk ${finalEmail} (via ${finalProvider})`
        : `Login berhasil, tapi aktivasi premium gagal: ${premium.why}`,
      data: {
        stats,
        email: finalEmail,
        provider: finalProvider,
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