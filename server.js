#!/usr/bin/env node
'use strict';

if (typeof fetch !== 'function') {
  console.error('Butuh Node.js 18+ (global fetch).');
  process.exit(1);
}

const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseAmXmlFile, parseAmXmlString } = require('./amxml');

// ─── Environment detection ────────────────────────────────────────
const IS_VERCEL = Boolean(process.env.VERCEL);
const BASE_URL = 'https://templateviral.web.id';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');

const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : (IS_VERCEL ? '/tmp/irgxymods-uploads' : path.resolve(ROOT_DIR, 'uploads'));

const OUTPUT_DIR = process.env.OUTPUT_DIR
  ? path.resolve(process.env.OUTPUT_DIR)
  : (IS_VERCEL ? '/tmp/irgxymods-outputs' : path.resolve(ROOT_DIR, 'outputs'));

const SESSION_PATH = process.env.SESSION_PATH
  ? path.resolve(process.env.SESSION_PATH)
  : (IS_VERCEL ? '/tmp/irgxymods-session.json' : path.resolve(ROOT_DIR, '.session.json'));

const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY_MB = IS_VERCEL ? 4.4 : 50; // 4.4 MB di Vercel (limit 4.5), 50 MB di lokal

// Buat folder yang diperlukan (aman untuk Vercel karena /tmp writable)
for (const dir of [UPLOAD_DIR, OUTPUT_DIR, path.dirname(SESSION_PATH)]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}

// ─── Utilities ────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const baseHeaders = (extra = {}) => ({
  'user-agent': USER_AGENT,
  'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  ...extra,
});

function log(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

// ─── Session ──────────────────────────────────────────────────────
function loadSession() {
  try {
    if (!fs.existsSync(SESSION_PATH)) {
      return { myTemplates: [], hiddenMine: [], seed: Math.floor(Math.random() * 2e9) };
    }
    const d = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    return {
      myTemplates: Array.isArray(d.myTemplates) ? d.myTemplates : [],
      hiddenMine: Array.isArray(d.hiddenMine) ? d.hiddenMine : [],
      seed: Number.isFinite(d.seed) ? d.seed : Math.floor(Math.random() * 2e9),
    };
  } catch {
    return { myTemplates: [], hiddenMine: [], seed: Math.floor(Math.random() * 2e9) };
  }
}

function saveSession(session) {
  const clean = {
    myTemplates: (session.myTemplates || []).slice(0, 60),
    hiddenMine: [...new Set(session.hiddenMine || [])].slice(-200),
    seed: session.seed,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(SESSION_PATH, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  } catch {}
  return clean;
}

function upsertMyTemplate(session, entry) {
  if (!entry || !entry.id) return session;
  session.myTemplates = [entry, ...session.myTemplates.filter((i) => i.id !== entry.id)].slice(0, 60);
  return saveSession(session);
}

// ─── HTTP helpers ─────────────────────────────────────────────────
async function fetchWithRetry(url, options = {}, { retries = 3, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: baseHeaders(options.headers || {}),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(ra) && ra > 0
          ? Math.min(30000, ra * 1000)
          : Math.min(15000, 800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
        await res.arrayBuffer().catch(() => {});
        await sleep(delay);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(Math.min(10000, 700 * Math.pow(2, attempt)) + Math.floor(Math.random() * 300));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error(`Request failed: ${url}`);
}

async function fetchJson(url, options = {}, cfg = {}) {
  const res = await fetchWithRetry(url, {
    ...options,
    headers: { accept: 'application/json', ...(options.headers || {}) },
  }, cfg);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return { res, data };
}

// ─── Parsers ──────────────────────────────────────────────────────
function parseTemplateId(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('ID atau URL wajib diisi.');
  if (/^[a-zA-Z0-9_-]+$/.test(raw) && !raw.includes('://')) return raw;
  const m = raw.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  throw new Error(`Format tidak valid: ${raw}`);
}

function extractGoogleDriveFileId(url) {
  const pats = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/uc\?id=([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/uc\?export=download&id=([a-zA-Z0-9_-]+)/,
  ];
  for (const p of pats) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

function extractAspect(w, h) {
  if (!w || !h) return null;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(w), Math.round(h));
  return `${Math.round(w) / d}:${Math.round(h) / d}`;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
    '.avif': 'image/avif',
  }[ext] || 'application/octet-stream';
}

function readImageDimensions(buf, fallback = { width: 1080, height: 1080 }) {
  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        off += 2; continue;
      }
      if (off + 3 >= buf.length) break;
      const segLen = buf.readUInt16BE(off + 2);
      if (segLen < 2) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && off + 8 < buf.length) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + segLen;
    }
  }
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.length >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  // WebP
  if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      return {
        width: 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16),
        height: 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16),
      };
    }
    if (chunk === 'VP8 ') {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  }
  return fallback;
}

function computeBitrate(w, h, fps) {
  const areaFactor = Math.pow((w * h) / (1080 * 1080), 0.72);
  const fpsFactor = Math.pow(Math.max(24, fps) / 30, 0.6);
  return Math.round(Math.max(2_000_000, Math.min(18_000_000, 5_300_000 * areaFactor * fpsFactor)));
}

// ─── URL normalization (CapCut / AM / TikTok / YouTube) ───────────
function normalizeCreateUrl(input) {
  const cleaned = String(input || '').trim();
  if (!cleaned) return null;

  if (/^\d{15,25}$/.test(cleaned)) {
    return { url: `https://www.capcut.com/template-detail/${cleaned}`, kind: 'template', app: 'capcut' };
  }

  const normalized = cleaned
    .replace(/\s*[([{<]\s*(?:dot|titik|ttk)\s*[)\]}>]\s*/gi, '.')
    .replace(/([a-z0-9])\s+(?:dot|titik|ttk)\s+(?=[a-z0-9])/gi, '$1.');

  const urlMatch = normalized.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s"'<>]*/i);
  const candidate = (urlMatch ? urlMatch[0] : normalized).replace(/[.,;!?'")\]}>…]+$/, '');

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
  } catch { return null; }

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = u.pathname || '/';

  if (/(^|\.)capcut\.(com|net)$/.test(host)) {
    const cleanedPath = pathname.replace(/^\/[a-z]{2}(-[a-z]{2})?\//, '/');
    const idMatch = /(?:template-detail|templates?)\/(?:[^/]*\/)?(\d{15,25})/.exec(cleanedPath);
    const id = (idMatch && idMatch[1]) ||
      ['templateId', 'template_id', 'create_id']
        .map((k) => u.searchParams.get(k))
        .find((v) => /^\d{15,25}$/.test(v || ''));
    if (id) return { url: `https://www.capcut.com/template-detail/${id}`, kind: 'template', app: 'capcut' };
    return cleanedPath.length > 2
      ? { url: `https://${u.hostname.toLowerCase()}${cleanedPath}`, kind: 'template', app: 'capcut' }
      : null;
  }

  if (host === 'alight.link' || host === 'alight.page.link') {
    return pathname.length >= 3
      ? { url: `https://${host}${pathname}`, kind: 'template', app: 'alight-motion' }
      : null;
  }

  const amShare = /\/share\/u\/[A-Za-z0-9_-]+\/p\/[A-Za-z0-9_-]+/.exec(pathname);
  if (amShare) {
    return {
      url: `https://${u.hostname.toLowerCase()}${pathname.slice(0, amShare.index + amShare[0].length)}`,
      kind: 'template',
      app: 'alight-motion',
    };
  }

  if (['vt.tiktok.com', 'vm.tiktok.com', 'vt.tt.site', 'vm.tt.site'].includes(host) ||
      ((host === 'tiktok.com' || host === 'tt.site') && /^\/t\/[A-Za-z0-9_-]+/i.test(pathname)) ||
      (host === 'tt.site' && /^\/[A-Za-z0-9_-]{4,}/i.test(pathname))) {
    return { url: u.href, kind: 'social', platform: 'tiktok' };
  }

  if (host === 'tiktok.com' || host === 'm.tiktok.com') {
    const m = /\/(?:@([^/]+)\/)?(?:video|photo|v)\/(\d{15,25})/i.exec(pathname);
    if (m) {
      return {
        url: m[1] ? `https://www.tiktok.com/@${m[1].replace(/^@/, '')}/video/${m[2]}` : `https://www.tiktok.com/video/${m[2]}`,
        kind: 'social', platform: 'tiktok',
      };
    }
    const itemId = u.searchParams.get('item_id') || u.searchParams.get('aweme_id');
    if (itemId && /^\d{15,25}$/.test(itemId)) {
      return { url: `https://www.tiktok.com/video/${itemId}`, kind: 'social', platform: 'tiktok' };
    }
  }

  if (host === 'youtu.be' && /^\/[A-Za-z0-9_-]{11}(?:[/?#]|$)/.test(pathname)) {
    return { url: `https://www.youtube.com/watch?v=${pathname.slice(1, 12)}`, kind: 'social', platform: 'youtube' };
  }

  if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) {
      return { url: `https://www.youtube.com/watch?v=${v}`, kind: 'social', platform: 'youtube' };
    }
    const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(pathname);
    if (m) return { url: `https://www.youtube.com/watch?v=${m[1]}`, kind: 'social', platform: 'youtube' };
  }

  return null;
}

// ─── Template APIs ────────────────────────────────────────────────
function mapTemplateItem(item) {
  const isProject = Array.isArray(item.projects) && item.projects.length > 1;
  const coverQuery = item.preview_v ? `?v=${encodeURIComponent(item.preview_v)}` : '';
  return {
    id: String(item.id),
    title: item.title || '',
    app: item.app || null,
    tier: item.tier || 'free',
    url: `${BASE_URL}/id/t/${encodeURIComponent(item.id)}`,
    type: isProject ? 'project' : 'foto',
    slots: Number.isFinite(item.slots) ? item.slots : null,
    projectCount: isProject ? item.projects.length : null,
    ratio: item.ratio || extractAspect(item.width, item.height),
    width: item.width || null,
    height: item.height || null,
    duration_s: item.duration_s ?? null,
    thumbnailUrl: `${BASE_URL}/api/t/${encodeURIComponent(item.id)}/cover.webp${coverQuery}`,
    previewUrl: item.preview ? `${BASE_URL}/api/t/${encodeURIComponent(item.id)}/preview.mp4${coverQuery}` : null,
  };
}

async function searchTemplates({ q = '', tab = 'semua', page = 1, limit = 20, app = null }) {
  const session = loadSession();
  const query = String(q || '').trim();
  const tabKind = tab === 'saya' || tab === 'mine' ? 'mine' : 'all';
  const params = new URLSearchParams({ kind: tabKind });
  if (app === 'alight-motion' || app === 'capcut') params.set('app', app);

  const mineIds = (session.myTemplates || [])
    .map((i) => i.id)
    .filter((id) => id && /^\d+$/.test(String(id)));
  if (mineIds.length) params.set('mine', [...new Set(mineIds)].join(','));
  if (session.hiddenMine?.length) params.set('hide', session.hiddenMine.join(','));

  if (tabKind === 'mine' && !mineIds.length) {
    return { query, tab, page, limit, total: 0, counts: { all: 0, ai: 0, mine: 0 }, next: null, items: [] };
  }

  let rawItems = [], counts = { all: 0, ai: 0, mine: mineIds.length }, next = null;

  if (tabKind === 'all' && !query) {
    const offset = (page - 1) * limit;
    params.set('seed', String(session.seed));
    params.set('limit', String(limit));
    if (offset > 0) params.set('offset', String(offset));
    const { data } = await fetchJson(`${BASE_URL}/api/templates?${params}`, { headers: { referer: `${BASE_URL}/id` } });
    rawItems = Array.isArray(data.items) ? data.items : [];
    counts = data.counts || counts;
    next = data.next ?? null;
  } else {
    const wantTotal = page * limit;
    if (query) params.set('q', query);
    params.set('limit', String(Math.min(60, wantTotal)));
    const { data } = await fetchJson(`${BASE_URL}/api/templates?${params}`, { headers: { referer: `${BASE_URL}/id` } });
    const allItems = Array.isArray(data.items) ? data.items : [];
    const start = (page - 1) * limit;
    rawItems = allItems.slice(start, start + limit);
    counts = data.counts || counts;
    next = data.next ?? (allItems.length > start + limit ? String(start + limit) : null);
  }

  return {
    query, tab: tabKind === 'mine' ? 'saya' : 'semua', page, limit,
    total: tabKind === 'mine' ? counts.mine : counts.all,
    counts, next,
    items: rawItems.map(mapTemplateItem),
  };
}

async function fetchTemplateDetails(id) {
  const [{ data: meta }, jobRes] = await Promise.all([
    fetchJson(`${BASE_URL}/api/t/${encodeURIComponent(id)}`, { headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(id)}` } }),
    fetchJson(`${BASE_URL}/api/t/${encodeURIComponent(id)}/job`, { headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(id)}` } })
      .catch((err) => ({ data: null, error: err })),
  ]);

  const job = jobRes.data;
  const engine = job?.engine === 'am' ? 'am' : meta.app === 'alight-motion' ? 'am' : 'capcut';
  const rawSlots = Array.isArray(job?.slots) ? job.slots : [];
  const slots = rawSlots.map((s, idx) => ({
    index: idx + 1,
    key: s.key || null,
    type: s.type || 'photo',
    width: s.width || null,
    height: s.height || null,
    ratio: extractAspect(s.width, s.height),
    startSec: Number(((s.start_us ?? 0) / 1e6).toFixed(3)),
  }));
  const previewQs = meta.preview_v ? `?v=${encodeURIComponent(meta.preview_v)}` : '';

  return {
    id: String(meta.id), title: meta.title || '', app: meta.app || null, engine,
    tier: meta.tier || 'free', needsLogin: meta.tier === 'pro',
    ratio: meta.ratio || extractAspect(meta.width, meta.height),
    width: job?.scene?.width || meta.width || null,
    height: job?.scene?.height || meta.height || null,
    fps: job?.scene?.fps || meta.fps || null,
    duration_s: meta.duration_s ?? job?.meta?.duration_s ?? null,
    slotCount: slots.length || meta.slots || 0,
    slots,
    author: meta.author || null,
    url: `${BASE_URL}/id/t/${encodeURIComponent(meta.id)}`,
    thumbnailUrl: `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/cover.webp${previewQs}`,
    previewUrl: meta.preview ? `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/preview.mp4${previewQs}` : null,
  };
}

// ─── Create from URL ──────────────────────────────────────────────
async function createFromUrl(rawUrl, flags, onLog) {
  const log = (m) => onLog?.(m);
  const parsed = normalizeCreateUrl(rawUrl);
  if (!parsed) {
    throw new Error('Link tidak valid. Format didukung: CapCut, Alight Motion (alight.link / alightcreative.com/share/...), TikTok, YouTube.');
  }

  const session = loadSession();
  let targetLink = parsed.url;
  let sourcePost = null;

  if (parsed.kind === 'social') {
    log(`Memindai ${parsed.platform}: ${parsed.url}`);
    const key = crypto.randomUUID().replace(/-/g, '');
    const { data } = await fetchJson(`${BASE_URL}/api/resolve-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
      body: JSON.stringify({ url: parsed.url, key }),
    }, { retries: 1, timeoutMs: 90000 });

    const presets = Array.isArray(data.presets) ? data.presets : [];
    if (!presets.length) {
      return { status: 'no_preset_found', sourceUrl: parsed.url, post: data.post || null, message: 'Tidak ada preset ditemukan pada postingan ini.' };
    }

    const chosen = presets[Math.min(Math.max(0, flags.pick - 1), presets.length - 1)];
    if (chosen.awaiting_review) {
      return { status: 'awaiting_review', preset: chosen, message: 'Preset menunggu review admin.' };
    }
    targetLink = chosen.link;
    const post = data.post || {};
    if (post.url) sourcePost = { url: post.url, platform: post.platform, author: post.author, title: post.title };
    log(`Preset ditemukan: ${targetLink}`);
  } else {
    log(`Mengirim link ${parsed.app}: ${targetLink}`);
  }

  const payload = sourcePost ? { url: targetLink, source_post: sourcePost } : { url: targetLink };
  const { data: queued } = await fetchJson(`${BASE_URL}/api/imports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
    body: JSON.stringify(payload),
  }, { retries: 1, timeoutMs: 45000 });

  if (queued.status === 'exists') {
    const first = (queued.templates && queued.templates[0]) || null;
    const firstId = queued.template || first?.id;
    if (firstId) {
      const details = await fetchTemplateDetails(firstId).catch(() => null);
      return {
        status: 'exists', id: String(firstId),
        url: `${BASE_URL}/id/t/${encodeURIComponent(firstId)}`,
        title: details?.title || first?.title || null,
        ratio: details?.ratio || first?.ratio || null,
        slots: details?.slotCount ?? first?.slots ?? null,
        duration_s: details?.duration_s ?? first?.duration_s ?? null,
      };
    }
  }

  if (queued.id) upsertMyTemplate(session, { id: queued.id, app: parsed.app, status: queued.status });

  const deadline = Date.now() + flags.timeout * 1000;
  let state = queued;
  while (queued.id && ['queued', 'building'].includes(state.status) && Date.now() < deadline) {
    log(`Status: ${state.status}${state.position ? ` (antrian #${state.position})` : ''}${state.step ? ` — ${state.step}` : ''}`);
    await sleep(2500);
    try {
      const { data } = await fetchJson(`${BASE_URL}/api/imports/${encodeURIComponent(queued.id)}`, { headers: { referer: `${BASE_URL}/id` } }, { retries: 2, timeoutMs: 15000 });
      state = data;
      upsertMyTemplate(session, { id: queued.id, status: state.status, template: state.template || null, projects: state.templates || null });
      if (state.status === 'error') throw new Error(state.error || 'Import gagal.');
    } catch (err) {
      if (err.status === 404) {
        session.myTemplates = session.myTemplates.filter((i) => i.id !== queued.id);
        saveSession(session);
        throw new Error('Import kedaluwarsa atau tidak ditemukan (404).');
      }
      throw err;
    }
  }

  if (['queued', 'building'].includes(state.status)) {
    throw new Error(`Timeout setelah ${flags.timeout}s. Status: ${state.status}.`);
  }

  const createdId = state.template || (Array.isArray(state.templates) && state.templates[0]?.id);
  const details = createdId ? await fetchTemplateDetails(createdId).catch(() => null) : null;
  return {
    status: state.status, id: createdId ? String(createdId) : null,
    url: createdId ? `${BASE_URL}/id/t/${encodeURIComponent(createdId)}` : null,
    title: details?.title || state.title || null,
    ratio: details?.ratio || null,
    slots: details?.slotCount ?? null,
    duration_s: details?.duration_s ?? null,
  };
}

// ─── Cloud Export ─────────────────────────────────────────────────
function buildOutputConfig(details, flags) {
  const baseW = Number(details.width) || 1080;
  const baseH = Number(details.height) || 1920;
  const shortSide = Math.min(baseW, baseH);
  const targetRes = flags.res > 0 ? flags.res : shortSide;
  const isAm = details.engine === 'am';
  const scale = targetRes && (targetRes < shortSide || isAm) ? targetRes / shortSide : 1;
  const outW = Math.max(2, Math.round(baseW * scale) & ~1);
  const outH = Math.max(2, Math.round(baseH * scale) & ~1);
  const srcFps = Math.max(1, Math.round(Number(details.fps) || 30));
  const outFps = flags.fps > 0 ? Math.min(60, flags.fps) : Math.min(60, srcFps);
  return { width: outW, height: outH, fps: outFps, bitrate: computeBitrate(outW, outH, outFps), audioBitrate: 192_000 };
}

async function uploadBlob(sha, buf, referer, onProgress) {
  let state = null;
  try {
    state = (await fetchJson(`${BASE_URL}/api/render/blobs/${sha}/part`, { headers: { referer } }, { retries: 1, timeoutMs: 15000 })).data;
  } catch { state = null; }
  if (state?.done) { onProgress?.(buf.length); return; }

  if (!state) {
    const res = await fetchWithRetry(`${BASE_URL}/api/render/blobs/${sha}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', origin: BASE_URL, referer },
      body: buf,
    }, { retries: 2, timeoutMs: 60000 });
    if (!res.ok) throw new Error(`Upload blob gagal: HTTP ${res.status}`);
    onProgress?.(buf.length);
    return;
  }

  let have = Number(state.have) || 0;
  const CHUNK = 8 * 1024 * 1024;
  while (have < buf.length) {
    const end = Math.min(buf.length, have + CHUNK);
    const { data } = await fetchJson(`${BASE_URL}/api/render/blobs/${sha}?offset=${have}&total=${buf.length}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', origin: BASE_URL, referer },
      body: buf.subarray(have, end),
    }, { retries: 3, timeoutMs: 60000 });
    if (data.done) break;
    have = Number(data.have) || end;
    onProgress?.(have);
  }
  onProgress?.(buf.length);
}

async function exportViaCloud(details, photoFiles, outPath, flags, onLog) {
  const referer = details.url;
  onLog?.('Mengecek status cloud render…');
  const { data: status } = await fetchJson(`${BASE_URL}/api/render/status`, { headers: { referer } }, { retries: 1, timeoutMs: 10000 });
  if (!status?.userExport) {
    throw Object.assign(new Error('Cloud render tidak aktif untuk guest.'), { cloudUnavailable: true });
  }

  const slots = details.slots.map((slot, idx) => {
    const buf = fs.readFileSync(photoFiles[idx]);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const dims = readImageDimensions(buf, { width: slot.width || details.width || 1080, height: slot.height || details.height || 1080 });
    return {
      key: slot.key, buf, sha,
      name: path.basename(photoFiles[idx]),
      type: getMimeType(photoFiles[idx]),
      info: { width: dims.width, height: dims.height, kind: 'photo' },
    };
  });

  onLog?.('Mengecek SHA-256 di server…');
  const { data: check } = await fetchJson(`${BASE_URL}/api/render/blobs/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL, referer },
    body: JSON.stringify({ hashes: slots.map((s) => s.sha) }),
  }, { retries: 2, timeoutMs: 20000 });

  const missing = new Set(Array.isArray(check.missing) ? check.missing : []);
  const toUpload = slots.filter((s) => missing.has(s.sha));
  if (toUpload.length) {
    onLog?.(`Mengupload ${toUpload.length} foto baru…`);
    const done = new Set();
    for (const item of toUpload) {
      if (done.has(item.sha)) continue;
      await uploadBlob(item.sha, item.buf, referer);
      done.add(item.sha);
      onLog?.(`Tersimpan: ${item.name} (${(item.buf.length / 1024).toFixed(1)} KB)`);
    }
  }

  const output = buildOutputConfig(details, flags);
  const slotsPayload = {};
  for (const s of slots) {
    slotsPayload[s.key] = {
      sha: s.sha, kind: 'photo', info: s.info,
      crop: null, trimStartSec: 0, volume: 1, type: s.type, name: s.name,
    };
  }

  onLog?.(`Mengirim job render (${output.width}×${output.height} @ ${output.fps}fps)…`);
  let job;
  try {
    const { data } = await fetchJson(`${BASE_URL}/api/render/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL, referer },
      body: JSON.stringify({ templateId: details.id, mode: 'export', output, slots: slotsPayload, texts: {} }),
    }, { retries: 1, timeoutMs: 30000 });
    job = data;
  } catch (err) {
    if ([403, 429, 503].includes(err.status)) err.cloudUnavailable = true;
    throw err;
  }
  if (!job?.id) throw new Error('Server tidak mengembalikan job ID.');

  onLog?.(`Job dibuat: ${job.id}`);

  // Poll untuk hasil
  const deadline = Date.now() + flags.timeout * 1000;
  let finalState = null;
  while (Date.now() < deadline) {
    await sleep(2500);
    try {
      const { data } = await fetchJson(`${BASE_URL}/api/render/jobs/${encodeURIComponent(job.id)}`, { headers: { referer } }, { retries: 1, timeoutMs: 15000 });
      if (data.state === 'done') { finalState = data; break; }
      if (data.state === 'failed') throw new Error(data.error || 'Render gagal.');
      if (data.progress !== undefined) {
        const pct = Math.round((Number(data.progress) || 0) * 100);
        onLog?.(`Progress: ${pct}%`);
      }
    } catch (err) {
      if (err.message?.includes('Render gagal')) throw err;
    }
  }
  if (!finalState) throw new Error(`Timeout menunggu hasil render (${flags.timeout}s)`);

  onLog?.('Mengunduh hasil…');
  const dl = await fetchWithRetry(
    `${BASE_URL}/api/render/jobs/${encodeURIComponent(job.id)}/result`,
    { headers: { referer } },
    { retries: 2, timeoutMs: Math.max(60000, flags.timeout * 1000) }
  );
  if (!dl.ok || !dl.body) throw new Error(`Download gagal: HTTP ${dl.status}`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = outPath + '.part';
  const ws = fs.createWriteStream(tmp);
  const reader = dl.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      ws.write(value);
      bytes += value.length;
    }
    await new Promise((res, rej) => { ws.end(res); ws.on('error', rej); });
    fs.renameSync(tmp, outPath);
  } catch (err) {
    ws.destroy();
    if (fs.existsSync(tmp)) try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }

  return {
    bytes,
    width: finalState.meta?.width || output.width,
    height: finalState.meta?.height || output.height,
    fps: finalState.meta?.fps || output.fps,
  };
}

// ─── Express App ──────────────────────────────────────────────────
const app = express();

app.use(express.json({ limit: `${MAX_BODY_MB}mb` }));
app.use(express.urlencoded({ extended: true, limit: `${MAX_BODY_MB}mb` }));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: {
    fileSize: MAX_BODY_MB * 1024 * 1024,
    files: IS_VERCEL ? 10 : 20,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (IMAGE_EXTS.has(ext)) cb(null, true);
    else cb(new Error(`Format tidak didukung: ${ext}`));
  },
});

// ─── Health / Diagnostic ──────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'irgxymods',
    version: '6.0.0',
    node: process.version,
    vercel: IS_VERCEL,
    maxBodyMB: MAX_BODY_MB,
    time: new Date().toISOString(),
  });
});

app.get('/api/diagnose', async (req, res) => {
  const checks = [];
  try {
    const t0 = Date.now();
    const r = await fetch(`${BASE_URL}/api/templates?limit=1`, { headers: baseHeaders() });
    checks.push({ name: 'templateviral API', ok: r.ok, status: r.status, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: 'templateviral API', ok: false, error: e.message });
  }
  try {
    const r = await fetchJson(`${BASE_URL}/api/render/status`, { headers: { referer: `${BASE_URL}/id` } });
    checks.push({ name: 'cloud render', ok: true, data: r.data });
  } catch (e) {
    checks.push({ name: 'cloud render', ok: false, error: e.message, status: e.status });
  }
  checks.push({ name: 'WebSocket', ok: typeof WebSocket === 'function' });
  checks.push({ name: 'Filesystem', ok: true, note: `upload=${UPLOAD_DIR}, writable=true` });
  res.json({
    ok: checks.every((c) => c.ok),
    checks,
    vercel: IS_VERCEL,
    limits: { maxBodyMB: MAX_BODY_MB, maxFiles: IS_VERCEL ? 10 : 20 },
  });
});

// ─── Search / Info ────────────────────────────────────────────────
app.get('/api/search', async (req, res) => {
  try {
    const result = await searchTemplates({
      q: req.query.q || '',
      tab: req.query.tab || 'semua',
      page: Math.max(1, parseInt(req.query.page, 10) || 1),
      limit: Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 20)),
      app: req.query.app || null,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/info/:input', async (req, res) => {
  try {
    res.json(await fetchTemplateDetails(parseTemplateId(req.params.input)));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── Create (NDJSON stream) ───────────────────────────────────────
app.post('/api/create', async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };

  try {
    const { url, pick = 1, timeout = 180 } = req.body || {};
    if (!url) { send({ type: 'error', error: 'URL wajib diisi' }); res.end(); return; }
    const result = await createFromUrl(url, { pick, timeout }, (msg) => send({ type: 'log', msg }));
    send({ type: 'done', result });
  } catch (err) {
    send({ type: 'error', error: err.message, status: err.status || null });
  } finally {
    res.end();
  }
});

// ─── Export (NDJSON stream) ───────────────────────────────────────
app.post('/api/export', upload.array('photos', 20), async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };

  const files = req.files || [];
  const cleanup = () => { for (const f of files) try { fs.unlinkSync(f.path); } catch {} };

  try {
    const { templateId, res: resStr, fps: fpsStr, timeout: timeoutStr } = req.body || {};
    if (!templateId) { send({ type: 'error', error: 'templateId wajib diisi' }); cleanup(); res.end(); return; }
    if (!files.length) { send({ type: 'error', error: 'Minimal 1 foto wajib diupload' }); cleanup(); res.end(); return; }

    const flags = {
      res: parseInt(resStr, 10) || 1080,
      fps: parseInt(fpsStr, 10) || 0,
      timeout: Math.max(10, parseInt(timeoutStr, 10) || 180),
    };
    const id = parseTemplateId(templateId);

    send({ type: 'log', msg: `Mengambil template #${id}…` });
    const details = await fetchTemplateDetails(id);

    if (details.needsLogin) throw new Error('Template Pro memerlukan login akun Pro (tidak didukung di mode guest)');
    if (details.slotCount > 0 && files.length !== details.slotCount) {
      throw new Error(`Template butuh ${details.slotCount} foto, Anda berikan ${files.length}`);
    }

    const outPath = path.join(OUTPUT_DIR, `export-${crypto.randomBytes(6).toString('hex')}.mp4`);
    const result = await exportViaCloud(details, files.map((f) => f.path), outPath, flags, (msg) => send({ type: 'log', msg }));

    const videoBuf = fs.readFileSync(outPath);
    try { fs.unlinkSync(outPath); } catch {}

    send({
      type: 'done',
      result: {
        templateId: details.id,
        title: details.title,
        engine: details.engine,
        slotsUsed: files.length,
        bytes: videoBuf.length,
        width: result.width,
        height: result.height,
        fps: result.fps,
        fileName: `irgxymods-${details.id}.mp4`,
      },
      video: videoBuf.toString('base64'),
    });
  } catch (err) {
    send({ type: 'error', error: err.message });
  } finally {
    cleanup();
    res.end();
  }
});

// ─── AM XML Parse (multipart file upload) ─────────────────────────
app.post('/api/amxml/parse', upload.single('xml'), async (req, res) => {
  const file = req.file;
  const cleanup = () => { if (file) try { fs.unlinkSync(file.path); } catch {} };
  if (!file) return res.status(400).json({ error: 'File XML wajib diunggah pada field "xml"' });

  const ext = path.extname(file.originalname).toLowerCase();
  if (!['.xml', '.amxml'].includes(ext)) {
    cleanup();
    return res.status(400).json({ error: `Format tidak didukung: ${ext}` });
  }

  const fileSizeMB = file.size / (1024 * 1024);
  log('amxml/parse', `File ${file.originalname} (${fileSizeMB.toFixed(2)} MB)`);

  try {
    const parsed = parseAmXmlFile(file.path);
    cleanup();
    res.json({ ok: true, ...parsed });
  } catch (err) {
    cleanup();
    res.status(400).json({ error: err.message });
  }
});

// ─── AM XML Fetch (smart URL handler) ─────────────────────────────
app.post('/api/amxml/fetch', async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'URL http/https wajib diisi' });
  }

  // ─── CASE 1: Google Drive ─────────────────────────────────────
  if (/drive\.google\.com/.test(url)) {
    try {
      const fileId = extractGoogleDriveFileId(url);
      if (!fileId) {
        return res.status(400).json({ error: 'Link Google Drive tidak valid. Format: /file/d/ID, /open?id=ID, /uc?id=ID.' });
      }

      log('amxml/fetch', `Google Drive file: ${fileId}`);
      const directUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;
      const r = await fetchWithRetry(directUrl, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          accept: '*/*',
        },
        redirect: 'follow',
      }, { retries: 2, timeoutMs: 90000 });

      const ct = (r.headers.get('content-type') || '').toLowerCase();
      let text = await r.text();

      // Handle Google Drive virus scan warning
      if (ct.includes('text/html')) {
        const m = text.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/);
        if (m) {
          log('amxml/fetch', 'Following virus-scan confirmation…');
          const r2 = await fetchWithRetry(m[0], {
            headers: { 'user-agent': 'Mozilla/5.0' },
            redirect: 'follow',
          }, { retries: 2, timeoutMs: 90000 });
          text = await r2.text();
        }
      }

      const isXml = /^\s*<\?xml/i.test(text) || /^\s*<scene[\s>]/i.test(text);
      if (!isXml) {
        return res.status(415).json({
          error: 'Google Drive tidak mengembalikan XML',
          hint: 'Pastikan: (1) File di Google Drive adalah XML Alight Motion, (2) Sharing diatur "Anyone with the link".',
          contentType: ct,
          preview: text.slice(0, 200),
        });
      }

      log('amxml/fetch', `Parsed XML dari Google Drive (${text.length} bytes)`);
      return res.json({ ok: true, ...parseAmXmlString(text, 'from-gdrive.xml') });
    } catch (err) {
      log('amxml/fetch', `GDrive error: ${err.message}`);
      return res.status(502).json({
        error: `Gagal mengambil dari Google Drive: ${err.message}`,
        hint: 'Pastikan link bisa diakses publik dan file berupa XML.',
      });
    }
  }

  // ─── CASE 2: Alight Motion Share Link ─────────────────────────
  if (/alightcreative\.com\/am\/share/.test(url)) {
    try {
      log('amxml/fetch', `AM share link: ${url.slice(0, 80)}…`);
      const r = await fetchWithRetry(url, {
        headers: {
          accept: 'application/xml, text/xml, text/html, */*',
        },
        redirect: 'follow',
      }, { retries: 2, timeoutMs: 60000 });

      const ct = (r.headers.get('content-type') || '').toLowerCase();
      const text = await r.text();
      const isXml = ct.includes('xml') || /^\s*<\?xml/i.test(text) || /^\s*<scene[\s>]/i.test(text);

      if (isXml) {
        log('amxml/fetch', `Parsed XML dari AM share`);
        return res.json({ ok: true, ...parseAmXmlString(text, 'from-am-share.xml') });
      }

      // Bukan XML — AM share adalah halaman HTML
      return res.status(415).json({
        error: 'Link AM share adalah halaman HTML, bukan XML langsung',
        hint: 'Alight Motion share link mengembalikan halaman HTML yang membutuhkan aplikasi AM untuk impor. '
          + 'Cara mendapatkan XML: '
          + '(1) Buka link ini di aplikasi Alight Motion di HP Anda, '
          + '(2) Setelah project terbuka di AM, tap ikon Export → pilih "XML" (bukan "Project Package"), '
          + '(3) Simpan file .xml ke penyimpanan HP, '
          + '(4) Upload file .xml ke website ini via tab "XML" → "Upload File XML", '
          + 'ATAU upload .xml ke Google Drive lalu paste link-nya via "Link XML / Google Drive".',
        contentType: ct,
        preview: text.slice(0, 300),
      });
    } catch (err) {
      log('amxml/fetch', `AM share error: ${err.message}`);
      return res.status(502).json({ error: `Gagal fetch link AM: ${err.message}` });
    }
  }

  // ─── CASE 3: Direct XML URL ───────────────────────────────────
  try {
    log('amxml/fetch', `Direct URL: ${url.slice(0, 80)}…`);
    const r = await fetchWithRetry(url, {
      headers: { accept: 'application/xml, text/xml, */*' },
      redirect: 'follow',
    }, { retries: 2, timeoutMs: 60000 });

    const ct = (r.headers.get('content-type') || '').toLowerCase();
    const text = await r.text();
    const isXml = ct.includes('xml') || /^\s*<\?xml/i.test(text) || /^\s*<scene[\s>]/i.test(text);

    if (!isXml) {
      return res.status(415).json({
        error: 'URL tidak mengembalikan konten XML',
        hint: 'Pastikan URL mengarah langsung ke file .xml atau halaman dengan Content-Type application/xml atau text/xml.',
        contentType: ct,
        preview: text.slice(0, 200),
      });
    }

    log('amxml/fetch', `Parsed XML dari direct URL (${text.length} bytes)`);
    return res.json({ ok: true, ...parseAmXmlString(text, new URL(url).hostname) });
  } catch (err) {
    log('amxml/fetch', `Direct URL error: ${err.message}`);
    return res.status(502).json({ error: `Gagal fetch URL: ${err.message}` });
  }
});

// ─── Google Drive Proxy (untuk direct download) ───────────────────
app.post('/api/gdrive/download', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL wajib diisi' });

  try {
    const fileId = extractGoogleDriveFileId(url);
    if (!fileId) return res.status(400).json({ error: 'Link Google Drive tidak valid' });

    const directUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;
    const r = await fetchWithRetry(directUrl, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        accept: '*/*',
      },
      redirect: 'follow',
    }, { retries: 2, timeoutMs: 90000 });

    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      const html = await r.text();
      const m = html.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/);
      if (m) {
        const r2 = await fetchWithRetry(m[0], {
          headers: { 'user-agent': 'Mozilla/5.0' },
          redirect: 'follow',
        }, { retries: 2, timeoutMs: 90000 });
        if (r2.ok) return streamToClient(r2, res);
      }
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return streamToClient(r, res);
  } catch (err) {
    res.status(502).json({
      error: `Download gagal: ${err.message}`,
      hint: 'Pastikan file di-share publik ("Anyone with link") dan link benar.',
    });
  }
});

function streamToClient(upstream, res) {
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  const cl = upstream.headers.get('content-length');
  if (cl) res.setHeader('Content-Length', cl);
  const reader = upstream.body.getReader();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch (e) {
      log('stream', e.message);
      res.destroy();
    }
  })();
}

// ─── Static files ─────────────────────────────────────────────────
app.use(express.static(PUBLIC_DIR));

// ─── Multer error handler ─────────────────────────────────────────
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const map = {
      LIMIT_FILE_SIZE: {
        status: 413,
        message: IS_VERCEL
          ? `File terlalu besar. Di Vercel batas maksimal ${MAX_BODY_MB} MB. Gunakan Google Drive untuk file lebih besar.`
          : `File terlalu besar (maks ${MAX_BODY_MB} MB).`,
      },
      LIMIT_FILE_COUNT: { status: 400, message: `Jumlah file melebihi batas (maks ${IS_VERCEL ? 10 : 20})` },
      LIMIT_UNEXPECTED_FILE: { status: 400, message: `Field "${err.field}" tidak dikenali` },
    };
    const m = map[err.code] || { status: 400, message: `Upload error: ${err.message}` };
    return res.status(m.status).json({ error: m.message });
  }
  if (err && /Format tidak didukung/i.test(err.message)) {
    return res.status(400).json({ error: err.message });
  }
  log('error', err.message);
  res.status(500).json({ error: err.message || 'Server error' });
});

// ─── 404 fallback ─────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: `Endpoint tidak ditemukan: ${req.method} ${req.originalUrl}`,
    hint: 'Endpoint tersedia: /api/health, /api/diagnose, /api/search, /api/info/:id, /api/create, /api/export, /api/amxml/parse, /api/amxml/fetch, /api/gdrive/download',
  });
});

// ─── Start (hanya saat dijalankan langsung, bukan di Vercel) ─────
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n═══════════════════════════════════════════════════════`);
    console.log(`  irgxymods v6.0 — http://localhost:${PORT}`);
    console.log(`═══════════════════════════════════════════════════════`);
    console.log(`  Node     : ${process.version}`);
    console.log(`  Vercel   : ${IS_VERCEL ? 'ya' : 'tidak'}`);
    console.log(`  Uploads  : ${UPLOAD_DIR}`);
    console.log(`  Outputs  : ${OUTPUT_DIR}`);
    console.log(`  Max body : ${MAX_BODY_MB} MB`);
    console.log(`═══════════════════════════════════════════════════════\n`);
  });

  if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
