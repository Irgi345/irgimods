/*
  ╔══════════════════════════════════════════════════════════════════════════╗
  ║  IRGXYMODS — AUTO PREMIUM ENGINE                                         ║
  ║  File        : app/api/auto/route.js                                     ║
  ║  Endpoint    : POST /api/auto                                            ║
  ║  Version     : 13.0.0 — Full Detailed Edition                            ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Alur kerja:                                                             ║
  ║    1. Buat email sementara (multi-provider: mail.tm → mail.gw → guerrilla)║
  ║    2. Kirim Firebase magic link                                          ║
  ║    3. Tunggu grace delay (antrean Firebase)                              ║
  ║    4. Poll inbox dengan filter cerdas (skip welcome/system email)        ║
  ║    5. Retry jika body email kosong (<pre></pre>) sebelum menyerah        ║
  ║    6. Ekstrak oobCode multi-pass (QP, HTML entity, URL, base64 MIME)     ║
  ║    7. Verifikasi ke Firebase                                             ║
  ║    8. Aktivasi premium via verifyPurchase                                ║
  ╠══════════════════════════════════════════════════════════════════════════╣
  ║  Perbaikan v13:                                                          ║
  ║    • Format multi-baris penuh + dokumentasi lengkap                      ║
  ║    • Body kosong Guerrilla (<pre></pre>) di-retry lintas-poll (bukan     ║
  ║      langsung di-mark seen), sehingga email yang belum selesai di-scrape ║
  ║      tetap dicoba sampai konten muncul                                   ║
  ║    • Body attempts map terpisah: max 6 percobaan tersebar dalam window   ║
  ║    • Grace delay 4s + poll interval 2.5s + empty retry delay 3s          ║
  ║    • Adaptive budget: provider pertama mendapat porsi lebih besar        ║
  ║    • Semua error path mengembalikan JSON + log + durationMs              ║
  ╚══════════════════════════════════════════════════════════════════════════╝
*/

'use strict';

const express = require('express');
const crypto  = require('crypto');
const fetch   = require('node-fetch');

const router = express.Router();

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 1 — SAFE LOADING LIB LOKAL
   Jika file lib belum di-rename dengan benar, route ini tidak akan membuat
   seluruh server crash, melainkan mengembalikan JSON 500 yang informatif.
   ═══════════════════════════════════════════════════════════════════════════ */
let auth                = null;
let friendlyFirebaseError = null;
let incrementStats      = null;
let getStats            = null;
let LIB_LOAD_ERROR      = null;

try {
  auth = require('../../../lib/auth');
  ({ friendlyFirebaseError } = require('../../../lib/errors'));
  ({ incrementStats, getStats } = require('../../../lib/stats'));
} catch (error) {
  LIB_LOAD_ERROR = error && error.message ? error.message : String(error);
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 2 — KONFIGURASI
   Semua nilai dapat dituning melalui Environment Variables di Vercel.
   ═══════════════════════════════════════════════════════════════════════════ */
function readInt(envKey, defaultValue, min, max) {
  const raw = Number(process.env[envKey]);
  if (!Number.isFinite(raw)) return defaultValue;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

const CONFIG = {
  /* Total waktu maksimum seluruh operasi auto mode (ms) */
  totalBudgetMs: readInt('AUTO_TOTAL_BUDGET_MS', 55000, 10000, 290000),

  /* Batas maksimum satu window polling untuk satu provider (ms) */
  maxPollPerProviderMs: readInt('AUTO_POLL_MAX_MS', 30000, 5000, 60000),

  /* Interval antar pengecekan inbox (ms) */
  pollIntervalMs: readInt('AUTO_POLL_INTERVAL_MS', 2500, 1500, 5000),

  /* Timeout per HTTP fetch — mencakup header + pembacaan body (ms) */
  fetchTimeoutMs: readInt('AUTO_FETCH_TIMEOUT_MS', 9000, 2000, 15000),

  /* Waktu yang dicadangkan untuk verifikasi Firebase + aktivasi premium (ms) */
  reserveAuthMs: readInt('AUTO_RESERVE_AUTH_MS', 10000, 3000, 20000),

  /* Jeda setelah mengirim magic link agar antrean Firebase sempat memproses */
  graceDelayMs: readInt('AUTO_GRACE_DELAY_MS', 4000, 2000, 8000),

  /* Berapa kali mencoba mengirim magic link ke provider yang sama */
  sendLinkAttempts: readInt('AUTO_SEND_LINK_ATTEMPTS', 2, 1, 3),

  /* Berapa kali retry saat body email kosong / <pre></pre> dalam satu poll */
  emptyBodyInlineRetries: readInt('AUTO_EMPTY_BODY_RETRIES', 2, 1, 4),

  /* Jeda antar retry body kosong (ms) */
  emptyBodyInlineDelayMs: readInt('AUTO_EMPTY_BODY_RETRY_MS', 2500, 1000, 5000),

  /* Batas total percobaan fetch body untuk satu email lintas poll (ms) */
  maxBodyAttemptsPerEmail: readInt('AUTO_MAX_BODY_ATTEMPTS', 6, 2, 10),
};

const BASE_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'user-agent': 'irgxymods-auto/13.0 (+https://irgimods.my.id)',
};

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 3 — UTILITAS UMUM
   ═══════════════════════════════════════════════════════════════════════════ */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isoNow() {
  return new Date().toISOString();
}

function toSeconds(ms) {
  return Math.round(ms / 1000);
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (_) {
    return String(url);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 4 — HTTP HELPER AMAN
   Timeout mencakup koneksi + pembacaan body, menggunakan AbortController.
   ═══════════════════════════════════════════════════════════════════════════ */
async function fetchRaw(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch (_) { /* noop */ }
  }, timeoutMs);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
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

async function fetchJson(url, options = {}, timeoutMs = CONFIG.fetchTimeoutMs) {
  const raw = await fetchRaw(url, options, timeoutMs);
  const host = hostOf(url);
  const trimmed = (raw.text || '').trim();

  let parsed = null;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      /* bukan JSON valid */
    }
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

  if (!parsed) {
    const preview = trimmed.slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(`Invalid JSON from ${host}: "${preview || '<empty>'}"`);
  }

  return parsed;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 5 — ANALISIS & SKOR EMAIL
   Mencegah email "Welcome" dari Guerrilla Mail / sistem ikut diproses.
   ═══════════════════════════════════════════════════════════════════════════ */
const SYSTEM_SENDER_HINTS = [
  'guerrillamail',
  'mail.tm',
  'mail.gw',
  '1secmail',
  'sharklasers',
  'grr.la',
  'guerrillamail.info',
  'guerrillamail.biz',
  'guerrillamail.org',
  'guerrillamailblock',
];

const WELCOME_SUBJECT_PATTERNS = [
  /welcome/i,
  /selamat datang/i,
  /thank you for using/i,
  /random user/i,
  /your temp/i,
  /account created/i,
  /email created/i,
  /disposable/i,
  /spam fighter/i,
  /verify your account/i,
];

const PRIORITY_SENDER_HINTS = [
  'firebase',
  'alightcreative',
  'alight-creative',
  'alight',
  'accounts.google',
  'no-reply',
  'noreply',
  'donotreply',
];

const PRIORITY_SUBJECT_PATTERNS = [
  /sign[\s-]?in/i,
  /log[\s-]?in/i,
  /magic\s*link/i,
  /alight/i,
  /verif/i,
  /confirm/i,
  /security\s*code/i,
  /your.*code/i,
  /action\s*required/i,
  /link/i,
];

function analyzeEmail(message) {
  const from    = String(message.from || '').toLowerCase();
  const subject = String(message.subject || '');
  const snippet = String(message.snippet || '');
  const combined = `${subject} ${snippet}`.toLowerCase();

  /* Hard-skip: email sistem / welcome */
  if (SYSTEM_SENDER_HINTS.some(hint => from.includes(hint))) {
    return {
      score: -100,
      reason: `pengirim sistem (${from.slice(0, 40)})`,
    };
  }

  if (WELCOME_SUBJECT_PATTERNS.some(pattern => pattern.test(subject) || pattern.test(snippet))) {
    return {
      score: -100,
      reason: `email welcome (${subject.slice(0, 40)})`,
    };
  }

  /* Skor prioritas */
  let score = 1;

  if (PRIORITY_SENDER_HINTS.some(hint => from.includes(hint))) {
    score += 100;
  }
  if (PRIORITY_SUBJECT_PATTERNS.some(pattern => pattern.test(subject))) {
    score += 80;
  }
  if (/alight|firebase|motion/i.test(combined)) {
    score += 50;
  }

  return {
    score,
    reason: score > 1 ? 'kandidat verifikasi' : 'netral',
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 6 — DEKODER & EKSTRAKSI oobCode MULTI-PASS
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
    } catch (_) {
      break;
    }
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
      if (/oobCode|firebase|alight/i.test(decoded)) {
        out.push(decoded);
      }
    } catch (_) {
      /* abaikan blok yang bukan base64 valid */
    }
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
    /* Pola 1: oobCode=TOKEN / oobCode%3DTOKEN */
    let match = text.match(/oobCode(?:=|%3D|%253D)["']?([A-Za-z0-9_-]{10,})/i);
    if (match) {
      const code = sanitizeOobCode(match[1]);
      if (code) return code;
    }

    /* Pola 2: JSON "oobCode": "TOKEN" */
    match = text.match(/["']?oobCode["']?\s*[:=]\s*["']([A-Za-z0-9_-]{10,})["']/i);
    if (match) {
      const code = sanitizeOobCode(match[1]);
      if (code) return code;
    }

    /* Pola 3: mode=signIn ... oobCode=TOKEN */
    match = text.match(/mode=signIn[^"'\s]*?oobCode(?:=|%3D)([A-Za-z0-9_-]{10,})/i);
    if (match) {
      const code = sanitizeOobCode(match[1]);
      if (code) return code;
    }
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

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 7 — DETEKSI BODY KOSONG
   Termasuk kasus khas Guerrilla Mail: <pre></pre>
   ═══════════════════════════════════════════════════════════════════════════ */
function isEffectivelyEmpty(body) {
  if (!body) return true;

  const text = String(body).trim();
  if (!text) return true;

  /* Kasus khas Guerrilla: <pre></pre> */
  if (/^<pre>\s*<\/pre>$/i.test(text)) return true;

  /* HTML kosong */
  if (/^<html>[\s\S]*<body>\s*<\/body>[\s\S]*<\/html>$/i.test(text)) return true;

  /* Terlalu pendek setelah strip HTML */
  const stripped = stripHtmlTags(text);
  if (stripped.length < 20 && /^[\s.…]+$/.test(stripped)) return true;

  return false;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 8 — PROVIDER EMAIL SEMENTARA
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── 8.1 Mail.tm / Mail.gw (API identik) ────────────────────────────────── */
async function createMailTmLike(baseUrl, providerName) {
  const domainsData = await fetchJson(`${baseUrl}/domains`, { headers: BASE_HEADERS });
  const all = domainsData['hydra:member'] ||
              domainsData.data ||
              (Array.isArray(domainsData) ? domainsData : []);

  const active = all.filter(domain =>
    domain && domain.domain && domain.isActive !== false && domain.isPrivate !== true
  );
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

  if (!tokenData.token) {
    throw new Error(`${providerName}: token kosong`);
  }

  const authHeaders = {
    ...BASE_HEADERS,
    authorization: `Bearer ${tokenData.token}`,
  };

  return {
    provider: providerName,
    address,

    async listMessages() {
      const data = await fetchJson(`${baseUrl}/messages?page=1`, { headers: authHeaders });
      const list = data['hydra:member'] ||
                   data.messages ||
                   data.data ||
                   (Array.isArray(data) ? data : []);

      return list
        .map(item => ({
          id: item && item.id,
          from: (item && item.from && (item.from.address || item.from.name)) || (item && item.from) || '',
          subject: (item && item.subject) || '',
          snippet: (item && item.intro) || '',
        }))
        .filter(item => item.id != null);
    },

    async fetchMessageContent(id) {
      /* Coba endpoint JSON terlebih dahulu */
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
      } catch (_) {
        /* lanjut ke download raw */
      }

      /* Fallback: raw MIME */
      const raw = await fetchRaw(
        `${baseUrl}/messages/${encodeURIComponent(id)}/download`,
        { headers: authHeaders }
      );
      if (!raw.ok) {
        throw new Error(`${providerName}: HTTP ${raw.status} untuk pesan ${id}`);
      }
      return raw.text || '';
    },
  };
}

/* ── 8.2 Guerrilla Mail ──────────────────────────────────────────────────── */
const GUERRILLA_ENDPOINT = 'https://api.guerrillamail.com/ajax.php';

async function createGuerrilla() {
  const data = await fetchJson(
    `${GUERRILLA_ENDPOINT}?f=get_email_address&lang=en&site=guerrillamail.com`,
    { headers: BASE_HEADERS }
  );

  const address = data && data.email_addr;
  const sidToken = (data && (data.sid_token || data.sid)) || '';

  if (!address || !address.includes('@')) {
    throw new Error('guerrilla: alamat email gagal dibuat');
  }

  return {
    provider: 'guerrilla',
    address,

    async listMessages() {
      let list = [];

      try {
        const dataList = await fetchJson(
          `${GUERRILLA_ENDPOINT}?f=get_email_list&offset=0&sid_token=${encodeURIComponent(sidToken)}`,
          { headers: BASE_HEADERS }
        );
        list = dataList.list || dataList.email_list || (Array.isArray(dataList) ? dataList : []);
      } catch (_) {
        const check = await fetchJson(
          `${GUERRILLA_ENDPOINT}?f=check_email&seq=0&sid_token=${encodeURIComponent(sidToken)}`,
          { headers: BASE_HEADERS }
        );
        list = check.list || check.email_list || [];
      }

      return list
        .map(item => ({
          id: item && (item.mail_id != null ? item.mail_id : item.id),
          from: (item && (item.mail_from || item.from)) || '',
          subject: (item && (item.mail_subject || item.subject)) || '',
          snippet: (item && (item.mail_excerpt || item.excerpt)) || '',
        }))
        .filter(item => item.id != null);
    },

    async fetchMessageContent(id) {
      const data = await fetchJson(
        `${GUERRILLA_ENDPOINT}?f=fetch_email&email_id=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sidToken)}`,
        { headers: BASE_HEADERS }
      );

      const parts = [];

      /* Prioritas 1: versi teks bersih */
      if (typeof data.mail_body_nohtml === 'string' && data.mail_body_nohtml.trim()) {
        parts.push(data.mail_body_nohtml);
      }

      /* Prioritas 2: body HTML */
      if (typeof data.mail_body === 'string' && data.mail_body.trim()) {
        parts.push(data.mail_body);

        const stripped = stripHtmlTags(data.mail_body);
        if (stripped) parts.push(stripped);
      }

      /* Prioritas 3: objek mentah */
      if (data.mail_body && typeof data.mail_body === 'object') {
        parts.push(JSON.stringify(data.mail_body));
      }

      return parts.filter(Boolean).join('\n');
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 9 — POLLING INBOX DENGAN RETRY BODY KOSONG LINTAS POLL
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
        log.push({
          step: 'warn',
          message: `Poll ${account.provider}: ${error.message}`,
          at: isoNow(),
        });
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

    /* Urutkan berdasarkan skor tertinggi */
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
        body = await account.fetchMessageContent(message.id);
      } catch (error) {
        log.push({
          step: 'warn',
          message: `Fetch msg ${message.id}: ${error.message}`,
          at: isoNow(),
        });
        seen.add(key);
        continue;
      }

      /* Retry inline jika body kosong */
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
            body = await account.fetchMessageContent(message.id);
          } catch (_) {
            /* abaikan */
          }

          if (!isEffectivelyEmpty(body)) break;
        }
      }

      /* Masih kosong setelah retry inline */
      if (isEffectivelyEmpty(body)) {
        const totalAttempts = (bodyAttempts.get(key) || 0) + 1;
        bodyAttempts.set(key, totalAttempts);

        const preview = String(body || '').replace(/\s+/g, ' ').slice(0, 100);

        if (totalAttempts < CONFIG.maxBodyAttemptsPerEmail) {
          /* Belum habis jatah → jangan mark seen, coba lagi di poll berikutnya */
          log.push({
            step: 'warn',
            message: `Body tetap kosong (attempt ${totalAttempts}/${CONFIG.maxBodyAttemptsPerEmail}). Preview: ${preview || '<empty>'}. Akan dicoba lagi.`,
            at: isoNow(),
          });
          continue;
        }

        /* Sudah habis jatah → baru mark seen */
        seen.add(key);
        log.push({
          step: 'warn',
          message: `Body tetap kosong setelah ${totalAttempts} percobaan. Preview: ${preview || '<empty>'}. Menyerah untuk email ini.`,
          at: isoNow(),
        });
        continue;
      }

      /* Coba ekstrak oobCode */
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

    await sleep(Math.min(CONFIG.pollIntervalMs, remaining));
  }

  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   BAGIAN 10 — HANDLER UTAMA POST /api/auto
   ═══════════════════════════════════════════════════════════════════════════ */
router.post('/', async (req, res) => {
  const log = [];
  const pushLog = (step, message) => {
    log.push({ step, message, at: isoNow() });
  };

  const startedAt = Date.now();
  const deadline = startedAt + CONFIG.totalBudgetMs;

  /* Validasi lib lokal */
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
      `Auto mode v13 dimulai (budget ${toSeconds(CONFIG.totalBudgetMs)}s, poll max ${toSeconds(CONFIG.maxPollPerProviderMs)}s/provider)`
    );

    const providers = [
      {
        name: 'mail.tm',
        create: () => createMailTmLike('https://api.mail.tm', 'mail.tm'),
      },
      {
        name: 'mail.gw',
        create: () => createMailTmLike('https://api.mail.gw', 'mail.gw'),
      },
      {
        name: 'guerrilla',
        create: () => createGuerrilla(),
      },
    ];

    const state = {
      seen: new Set(),
      bodyAttempts: new Map(),
    };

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

      /* ── Buat akun email ── */
      let account = null;

      try {
        account = await provider.create();
        pushLog('email', `Email siap (${provider.name}): ${account.address}`);
      } catch (error) {
        pushLog('warn', `${provider.name} gagal buat email: ${error.message}`);
        continue;
      }

      /* ── Kirim magic link dengan retry ── */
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

        if (attempt < CONFIG.sendLinkAttempts) {
          await sleep(800);
        }
      }

      if (!linkSent) continue;

      /* ── Grace delay untuk antrean Firebase ── */
      pushLog('poll', `Menunggu ${CONFIG.graceDelayMs}ms untuk antrean Firebase...`);
      await sleep(CONFIG.graceDelayMs);

      /* ── Window polling adaptif ── */
      const timeLeft = Math.max(0, deadline - Date.now() - CONFIG.reserveAuthMs);
      const weighted = i === 0
        ? Math.floor(timeLeft * 0.65)
        : Math.floor(timeLeft / remainingProviders);

      const pollBudget = Math.min(
        CONFIG.maxPollPerProviderMs,
        Math.max(5000, weighted)
      );

      const pollDeadline = Math.min(
        deadline - CONFIG.reserveAuthMs,
        Date.now() + pollBudget
      );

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

    /* ── Jika tidak ada email yang ditemukan ── */
    if (!found) {
      const elapsed = toSeconds(Date.now() - startedAt);
      const msg = `Email verifikasi tidak diterima dari semua provider dalam ${elapsed}s. Coba lagi, naikkan AUTO_TOTAL_BUDGET_MS, atau gunakan Manual Mode.`;

      pushLog('error', msg);

      return res.json({
        success: false,
        message: msg,
        log,
        durationMs: Date.now() - startedAt,
      });
    }

    const finalEmail = found.account.address;
    const finalProvider = found.account.provider;

    /* ── Verifikasi oobCode ke Firebase ── */
    pushLog('verify', `Memverifikasi oobCode (${found.oobCode.slice(0, 12)}...)`);

    let verification = null;

    try {
      verification = await auth.auth(finalEmail, found.oobCode);
    } catch (error) {
      pushLog('error', `auth.auth exception: ${error.message}`);
      return res.json({
        success: false,
        message: error.message,
        log,
        durationMs: Date.now() - startedAt,
      });
    }

    if (!verification || !verification.ok) {
      const msg = friendlyFirebaseError((verification && verification.why) || 'verifikasi gagal');
      pushLog('error', `Verifikasi gagal: ${msg}`);
      return res.json({
        success: false,
        message: msg,
        log,
        durationMs: Date.now() - startedAt,
      });
    }

    pushLog('verify', 'Verifikasi berhasil');

    /* ── Aktivasi premium ── */
    pushLog('premium', 'Mengaktifkan premium...');

    let premium;

    try {
      premium = await auth.pro(verification.id);
    } catch (error) {
      premium = {
        ok: false,
        why: error.message || 'auth.pro exception',
        order: null,
      };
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
      pushLog('done', `Premium aktif! order: ${premium.order}`);
    } else {
      pushLog('warn', `Login berhasil, aktivasi premium gagal: ${premium.why}`);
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
        uid: verification.uid,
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