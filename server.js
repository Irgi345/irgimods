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
const { spawn } = require('node:child_process');
const { parseAmXmlFile, parseAmXmlString } = require('./amxml');

let FFMPEG_PATH = null;
try { FFMPEG_PATH = require('ffmpeg-static'); } catch { FFMPEG_PATH = 'ffmpeg'; }

// ─── Environment ──────────────────────────────────────────────────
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
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.opus', '.flac']);
const XML_EXTS = new Set(['.xml', '.amxml']);
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY_MB = IS_VERCEL ? 4.4 : 50;

for (const dir of [UPLOAD_DIR, OUTPUT_DIR, path.dirname(SESSION_PATH)]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}

// ─── Dynamic import ESM lib ───────────────────────────────────────
let _tvModule = null;
let _tvError = null;
async function getTV() {
  if (_tvModule) return _tvModule;
  if (_tvError) throw _tvError;
  try {
    _tvModule = await import('./lib/templateviral.mjs');
    return _tvModule;
  } catch (err) {
    _tvError = err;
    throw err;
  }
}

// ─── Utilities ────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const baseHeaders = (extra = {}) => ({
  'user-agent': USER_AGENT,
  'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  ...extra,
});
function log(tag, msg) {
  console.log(`[${new Date().toISOString()}] [${tag}] ${msg}`);
}
function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch {}
}
function cleanupFiles(files) {
  for (const f of files || []) safeUnlink(f?.path);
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
  try { fs.writeFileSync(SESSION_PATH, JSON.stringify(clean, null, 2) + '\n', 'utf8'); } catch {}
  return clean;
}
function upsertMyTemplate(session, entry) {
  if (!entry || !entry.id) return session;
  session.myTemplates = [entry, ...session.myTemplates.filter((i) => i.id !== entry.id)].slice(0, 60);
  return saveSession(session);
}

// ─── Plain HTTP helpers (fallback legacy + GDrive) ────────────────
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

async function plainFetchJson(url, options = {}, { retries = 2, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        headers: baseHeaders({ accept: 'application/json', ...(options.headers || {}) }),
        signal: controller.signal,
      });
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
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      if (attempt < retries) {
        await sleep(500 * (attempt + 1));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error(`Request failed: ${url}`);
}

async function plainPutBlob(sha, buf, offset = 0, total = null, referer) {
  const q = (offset > 0 || total !== null) ? `?offset=${offset}&total=${total}` : '';
  const res = await fetch(`${BASE_URL}/api/render/blobs/${encodeURIComponent(sha)}${q}`, {
    method: 'PUT',
    headers: baseHeaders({
      'content-type': 'application/octet-stream',
      origin: BASE_URL,
      referer: referer || `${BASE_URL}/id`,
    }),
    body: buf,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) throw new Error(data?.error || `Upload blob gagal: HTTP ${res.status}`);
  return data;
}

// ─── Parsers / helpers ────────────────────────────────────────────
function parseTemplateId(input) {
  const raw = String(input || '').trim();
  if (!raw) throw Object.assign(new Error('ID atau URL wajib diisi.'), { status: 400 });
  if (/^[a-zA-Z0-9_-]+$/.test(raw) && !raw.includes('://')) return raw;
  const m = raw.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  const am = raw.match(/\/am\/share\/u\/([A-Za-z0-9_-]+)/i);
  if (am) return am[1];
  const al = raw.match(/alight\.link\/([A-Za-z0-9_-]+)/i);
  if (al) return al[1];
  throw Object.assign(new Error(`Format tidak valid: ${raw}`), { status: 400 });
}

function extractGoogleDriveFileId(url) {
  const pats = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/uc\?[^#]*id=([a-zA-Z0-9_-]+)/,
    /drive\.usercontent\.google\.com\/download\?[^#]*id=([a-zA-Z0-9_-]+)/,
  ];
  for (const p of pats) {
    const m = String(url).match(p);
    if (m) return m[1];
  }
  return null;
}

function extractAspect(w, h) {
  if (!w || !h) return null;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(w), Math.round(h)) || 1;
  return `${Math.round(w) / d}:${Math.round(h) / d}`;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return ({
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
    '.avif': 'image/avif', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  }[ext] || 'application/octet-stream');
}

function readImageDimensions(buf, fallback = { width: 1080, height: 1080 }) {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        off += 2;
        continue;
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
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      return {
        width: 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16),
        height: 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16),
      };
    }
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return fallback;
}

function computeBitrate(w, h, fps) {
  const areaFactor = Math.pow((w * h) / (1080 * 1080), 0.72);
  const fpsFactor = Math.pow(Math.max(24, fps) / 30, 0.6);
  return Math.round(Math.max(2_000_000, Math.min(18_000_000, 5_300_000 * areaFactor * fpsFactor)));
}

// ─── URL normalization ────────────────────────────────────────────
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
  try { u = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`); } catch { return null; }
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
      ? { url: `https://${host}${pathname}${u.search}`, kind: 'template', app: 'alight-motion' }
      : null;
  }

  // Support both /am/share/u/.../p/... and /am/share/u/...
  if ((host === 'alightcreative.com' || host.endsWith('.alightcreative.com')) && /^\/am\/share\//i.test(pathname)) {
    return { url: `https://${host}${pathname}${u.search}`, kind: 'template', app: 'alight-motion' };
  }
  const amShare = /\/share\/u\/[A-Za-z0-9_-]+(?:\/p\/[A-Za-z0-9_-]+)?/.exec(pathname);
  if (amShare && /alight/i.test(host)) {
    return {
      url: `https://${host}${pathname.slice(0, amShare.index + amShare[0].length)}`,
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
        url: m[1]
          ? `https://www.tiktok.com/@${m[1].replace(/^@/, '')}/video/${m[2]}`
          : `https://www.tiktok.com/video/${m[2]}`,
        kind: 'social',
        platform: 'tiktok',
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

// ─── Template mapping ─────────────────────────────────────────────
function mapAnyTemplateToLegacy(item) {
  if (!item) return null;
  const isProject = Array.isArray(item.projects) && item.projects.length > 1;
  const id = String(item.id);
  const previewV = item.preview_v || item.previewV;
  return {
    id,
    title: item.title || '',
    app: item.app || null,
    tier: item.tier || 'free',
    url: item.pageUrl || item.url || `${BASE_URL}/id/t/${encodeURIComponent(id)}`,
    type: isProject ? 'project' : 'foto',
    slots: item.photoSlots ?? item.slots ?? null,
    projectCount: isProject ? item.projects.length : null,
    ratio: item.ratio || extractAspect(item.width, item.height),
    width: item.width || null,
    height: item.height || null,
    duration_s: item.durationSeconds ?? item.duration_s ?? null,
    thumbnailUrl: item.coverUrl || item.thumbnailUrl || `${BASE_URL}/api/t/${encodeURIComponent(id)}/cover.webp${previewV ? `?v=${encodeURIComponent(previewV)}` : ''}`,
    previewUrl: item.previewUrl || (item.preview ? `${BASE_URL}/api/t/${encodeURIComponent(id)}/preview.mp4${previewV ? `?v=${encodeURIComponent(previewV)}` : ''}` : null),
  };
}

// ─── Search ───────────────────────────────────────────────────────
async function searchTemplates({ q = '', tab = 'semua', page = 1, limit = 20, app = null }) {
  const session = loadSession();
  const query = String(q || '').trim();
  const tabKind = tab === 'saya' || tab === 'mine' ? 'mine' : 'all';
  const mineIds = (session.myTemplates || [])
    .map((i) => i.id)
    .filter((id) => id && /^\d+$/.test(String(id)));

  if (tabKind === 'mine' && !mineIds.length) {
    return { query, tab, page, limit, total: 0, counts: { all: 0, ai: 0, mine: 0 }, next: null, items: [] };
  }

  const offset = (page - 1) * limit;
  let result = null;

  try {
    const tv = await getTV();
    result = await tv.listTemplates({
      kind: tabKind,
      app: app === 'alight-motion' || app === 'capcut' ? app : undefined,
      query: query || undefined,
      seed: tabKind === 'all' && !query ? session.seed : undefined,
      offset,
      limit,
      mine: tabKind === 'mine' ? [...new Set(mineIds)] : undefined,
      hide: session.hiddenMine?.length ? session.hiddenMine : undefined,
    });
  } catch (err) {
    const params = new URLSearchParams();
    params.set('kind', tabKind);
    if (app === 'alight-motion' || app === 'capcut') params.set('app', app);
    if (query) params.set('q', query);
    if (tabKind === 'all' && !query) {
      params.set('seed', String(session.seed));
      params.set('offset', String(offset));
      params.set('limit', String(limit));
    } else {
      params.set('limit', String(Math.min(60, page * limit)));
    }
    if (tabKind === 'mine') params.set('mine', [...new Set(mineIds)].join(','));
    if (session.hiddenMine?.length) params.set('hide', session.hiddenMine.join(','));
    const { data } = await plainFetchJson(`${BASE_URL}/api/templates?${params.toString()}`, {
      headers: { referer: `${BASE_URL}/id` },
    });
    const allItems = Array.isArray(data.items) ? data.items : [];
    result = {
      items: (tabKind === 'all' && !query) ? allItems : allItems.slice(offset, offset + limit),
      counts: data.counts || { all: allItems.length, ai: 0, mine: mineIds.length },
      nextOffset: data.next ?? null,
    };
  }

  const items = (result.items || []).map(mapAnyTemplateToLegacy);
  return {
    query,
    tab: tabKind === 'mine' ? 'saya' : 'semua',
    page,
    limit,
    total: result.counts?.all ?? items.length,
    counts: result.counts || { all: items.length, ai: 0, mine: mineIds.length },
    next: result.nextOffset ?? null,
    items,
  };
}

// ─── Template details ─────────────────────────────────────────────
async function fetchTemplateDetails(id) {
  const rawId = String(id ?? '').trim();
  if (!rawId) throw Object.assign(new Error('ID template kosong'), { status: 400 });

  // Non-numeric (Alight Motion URL/token) -> gunakan resolver ESM yang mendukung URL AM
  if (!/^\d+$/.test(rawId)) {
    const tv = await getTV();
    const [meta, job] = await Promise.all([
      tv.templateDetail(rawId),
      tv.templateJob(rawId).catch(() => null),
    ]);
    const slotsRaw = Array.isArray(job?.slots) ? job.slots : (Array.isArray(meta.slots) ? meta.slots : []);
    const slots = slotsRaw.map((s, idx) => ({
      index: idx + 1,
      key: s.key || `slot-${idx + 1}`,
      type: s.type || 'image',
      width: s.width || meta.width || 1080,
      height: s.height || meta.height || 1920,
      ratio: extractAspect(s.width || meta.width, s.height || meta.height),
      startSec: Number(((s.startSeconds ?? (s.start_us !== undefined ? s.start_us / 1e6 : 0)) || 0).toFixed(3)),
    }));
    return {
      id: String(meta.id || rawId),
      title: meta.title || job?.title || '(Alight Motion Template)',
      app: 'alight-motion',
      engine: 'am',
      tier: meta.tier || 'free',
      needsLogin: false,
      ratio: meta.ratio || extractAspect(meta.width, meta.height) || '9:16',
      width: job?.width || meta.width || 1080,
      height: job?.height || meta.height || 1920,
      fps: job?.fps || meta.fps || 30,
      duration_s: meta.durationSeconds ?? job?.durationSeconds ?? 5,
      slotCount: slots.length || meta.photoSlots || 0,
      slots,
      author: meta.author || null,
      url: meta.sourceUrl || meta.pageUrl || meta.url || rawId,
      thumbnailUrl: meta.coverUrl || null,
      previewUrl: meta.previewUrl || null,
      xml: meta.xml || job?.xml || null,
      xmlUrl: meta.xmlUrl || job?.xmlUrl || null,
      xmlMode: Boolean(meta.xml || job?.xml),
    };
  }

  const numericId = rawId;
  let meta = null;
  let job = null;

  try {
    const tv = await getTV();
    const [m, j] = await Promise.all([
      tv.templateDetail(numericId),
      tv.templateJob(numericId).catch(() => null),
    ]);
    meta = m;
    job = j;
  } catch (err) {
    const [{ data: m }, jobRes] = await Promise.all([
      plainFetchJson(`${BASE_URL}/api/t/${encodeURIComponent(numericId)}`, {
        headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(numericId)}` },
      }),
      plainFetchJson(`${BASE_URL}/api/t/${encodeURIComponent(numericId)}/job`, {
        headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(numericId)}` },
      }).catch(() => ({ data: null })),
    ]);
    meta = m;
    job = jobRes.data;
  }

  const engine = job?.engine === 'am' ? 'am' : meta.app === 'alight-motion' ? 'am' : 'capcut';
  const rawSlots = Array.isArray(job?.slots) ? job.slots : [];
  const slots = rawSlots.map((s, idx) => ({
    index: idx + 1,
    key: s.key || null,
    type: s.type || 'photo',
    width: s.width || null,
    height: s.height || null,
    ratio: extractAspect(s.width, s.height),
    startSec: Number(((s.startSeconds ?? (s.start_us !== undefined ? s.start_us / 1e6 : 0)) || 0).toFixed(3)),
  }));
  const previewV = meta.preview_v || meta.previewV;

  return {
    id: String(meta.id),
    title: meta.title || '',
    app: meta.app || null,
    engine,
    tier: meta.tier || 'free',
    needsLogin: meta.tier === 'pro',
    ratio: meta.ratio || extractAspect(meta.width, meta.height),
    width: job?.width || job?.scene?.width || meta.width || null,
    height: job?.height || job?.scene?.height || meta.height || null,
    fps: job?.fps || job?.scene?.fps || meta.fps || null,
    duration_s: meta.durationSeconds ?? meta.duration_s ?? job?.durationSeconds ?? job?.meta?.duration_s ?? null,
    slotCount: slots.length || meta.photoSlots || meta.slots || 0,
    slots,
    author: meta.author || null,
    url: meta.pageUrl || meta.url || `${BASE_URL}/id/t/${encodeURIComponent(meta.id)}`,
    thumbnailUrl: meta.coverUrl || `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/cover.webp${previewV ? `?v=${encodeURIComponent(previewV)}` : ''}`,
    previewUrl: meta.previewUrl || (meta.preview ? `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/preview.mp4${previewV ? `?v=${encodeURIComponent(previewV)}` : ''}` : null),
  };
}

// ─── Plain fallbacks for create ───────────────────────────────────
async function plainResolveLink(url) {
  const key = crypto.randomUUID().replace(/-/g, '');
  const { data } = await plainFetchJson(`${BASE_URL}/api/resolve-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
    body: JSON.stringify({ url, key }),
  }, { retries: 1, timeoutMs: 90000 });
  return data;
}

async function plainImportCreate(url, sourcePost = null) {
  const payload = sourcePost ? { url, source_post: sourcePost } : { url };
  const { data } = await plainFetchJson(`${BASE_URL}/api/imports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
    body: JSON.stringify(payload),
  }, { retries: 1, timeoutMs: 45000 });
  return data;
}

async function plainImportGet(id) {
  const { data } = await plainFetchJson(`${BASE_URL}/api/imports/${encodeURIComponent(id)}`, {
    headers: { referer: `${BASE_URL}/id` },
  }, { retries: 1, timeoutMs: 15000 });
  return data;
}

function mapPresetAny(p) {
  if (!p) return null;
  return {
    app: p.app,
    appName: p.appName || (p.app === 'alight-motion' ? 'Alight Motion' : p.app === 'capcut' ? 'CapCut' : p.app),
    id: p.id,
    title: p.title,
    link: p.link,
    foundIn: p.foundIn || p.found_in,
    foundInName: p.foundInName || p.label || p.found_in,
    label: p.label,
    obfuscated: Boolean(p.obfuscated),
    communitySource: Boolean(p.communitySource ?? p.community_source),
    awaitingReview: Boolean(p.awaitingReview ?? p.awaiting_review),
    existingTemplate: p.existingTemplate || (p.existing_template ? mapAnyTemplateToLegacy(p.existing_template) : null),
  };
}

// ─── Create from URL ──────────────────────────────────────────────
async function createFromUrl(rawUrl, flags, onLog) {
  const logFn = (m) => onLog?.(m);
  const parsed = normalizeCreateUrl(rawUrl);
  if (!parsed) {
    throw Object.assign(
      new Error('Link tidak valid. Format didukung: CapCut, Alight Motion (alight.link / alightcreative.com/am/share/...), TikTok, YouTube.'),
      { status: 400 }
    );
  }

  // Jangan pernah memanggil import untuk link Alight Motion di sini.
  if (parsed.app === 'alight-motion') {
    throw Object.assign(
      new Error('Link Alight Motion tidak diimpor lewat createFromUrl. Gunakan resolver XML Alight Motion.'),
      { status: 422, hint: 'Gunakan tab Detail/XML atau upload file XML Alight Motion.' }
    );
  }

  const session = loadSession();
  let targetLink = parsed.url;
  let sourcePost = null;

  if (parsed.kind === 'social') {
    logFn(`Memindai ${parsed.platform}: ${parsed.url}`);
    let resolved;
    try {
      const tv = await getTV();
      resolved = await tv.resolveLink(parsed.url);
    } catch {
      resolved = await plainResolveLink(parsed.url);
    }
    const presets = (resolved?.presets || []).map(mapPresetAny).filter(Boolean);
    if (!presets.length) {
      return {
        status: 'no_preset_found',
        sourceUrl: parsed.url,
        post: resolved?.post || null,
        message: 'Tidak ada preset ditemukan pada postingan ini.',
      };
    }

    const chosen = presets[Math.min(Math.max(0, flags.pick - 1), presets.length - 1)];
    if (chosen.awaitingReview) {
      return { status: 'awaiting_review', preset: chosen, message: 'Preset menunggu review admin.' };
    }

    if (chosen.existingTemplate?.id) {
      logFn(`Preset sudah ada sebagai template #${chosen.existingTemplate.id}`);
      const details = await fetchTemplateDetails(chosen.existingTemplate.id).catch(() => null);
      return {
        status: 'exists',
        id: String(chosen.existingTemplate.id),
        url: details?.url || `${BASE_URL}/id/t/${encodeURIComponent(chosen.existingTemplate.id)}`,
        title: details?.title || chosen.existingTemplate.title || null,
        ratio: details?.ratio || chosen.existingTemplate.ratio || null,
        slots: details?.slotCount ?? chosen.existingTemplate.slots ?? null,
        duration_s: details?.duration_s ?? chosen.existingTemplate.duration_s ?? null,
      };
    }

    targetLink = chosen.link;
    const post = resolved.post || {};
    if (post.url) {
      sourcePost = {
        url: post.url,
        platform: post.platform,
        author: post.author,
        title: post.title,
      };
    }
    logFn(`Preset ditemukan: ${targetLink}`);
  } else {
    logFn(`Mengirim link ${parsed.app}: ${targetLink}`);
  }

  let queued;
  try {
    const tv = await getTV();
    queued = await tv.importCreate(targetLink, sourcePost);
  } catch {
    queued = await plainImportCreate(targetLink, sourcePost);
  }

  if (queued?.status === 'exists') {
    const first = (queued.templates && queued.templates[0]) || null;
    const firstId = queued.template || first?.id;
    if (firstId) {
      const details = await fetchTemplateDetails(firstId).catch(() => null);
      return {
        status: 'exists',
        id: String(firstId),
        url: details?.url || `${BASE_URL}/id/t/${encodeURIComponent(firstId)}`,
        title: details?.title || first?.title || null,
        ratio: details?.ratio || first?.ratio || null,
        slots: details?.slotCount ?? first?.slots ?? null,
        duration_s: details?.duration_s ?? first?.duration_s ?? null,
      };
    }
  }

  if (queued?.id) upsertMyTemplate(session, { id: queued.id, app: parsed.app, status: queued.status });

  const timeoutSec = Math.max(10, Number(flags.timeout) || 180);
  const deadline = Date.now() + timeoutSec * 1000;
  let state = queued || {};

  while (queued?.id && ['queued', 'building'].includes(state.status) && Date.now() < deadline) {
    logFn(`Status: ${state.status}${state.position ? ` (antrian #${state.position})` : ''}${state.step ? ` — ${state.step}` : ''}`);
    await sleep(2500);
    try {
      let nextState;
      try {
        const tv = await getTV();
        nextState = await tv.importGet(queued.id);
      } catch (err) {
        if (err.code === 'NOT_FOUND' || err.status === 404) throw err;
        nextState = await plainImportGet(queued.id);
      }
      state = nextState;
      upsertMyTemplate(session, {
        id: queued.id,
        status: state.status,
        template: state.template || null,
        projects: state.templates || null,
      });
      if (state.status === 'error') throw new Error(state.error || 'Import gagal.');
    } catch (err) {
      if (err.code === 'NOT_FOUND' || err.status === 404) {
        session.myTemplates = session.myTemplates.filter((i) => i.id !== queued.id);
        saveSession(session);
        throw Object.assign(new Error('Import kedaluwarsa atau tidak ditemukan (404).'), { status: 404 });
      }
      throw err;
    }
  }

  if (['queued', 'building'].includes(state.status)) {
    throw Object.assign(new Error(`Timeout setelah ${timeoutSec}s. Status: ${state.status}.`), { status: 504 });
  }

  if (state.status === 'error') {
    throw Object.assign(new Error(state.error || 'Import gagal.'), { status: 502 });
  }

  const createdId = state.template || (Array.isArray(state.templates) && state.templates[0]?.id);
  const details = createdId ? await fetchTemplateDetails(createdId).catch(() => null) : null;

  return {
    status: state.status || 'done',
    id: createdId ? String(createdId) : null,
    url: createdId ? `${BASE_URL}/id/t/${encodeURIComponent(createdId)}` : null,
    title: details?.title || state.title || null,
    ratio: details?.ratio || null,
    slots: details?.slotCount ?? null,
    duration_s: details?.duration_s ?? null,
  };
}

// ─── XML / AM resolver (Google Drive, direct, AM share, template) ──
const resolveCache = new Map();
function cacheGet(key) {
  const e = resolveCache.get(key);
  if (!e) return null;
  if (Date.now() - e.ts > 5 * 60 * 1000) {
    resolveCache.delete(key);
    return null;
  }
  return e.value;
}
function cacheSet(key, value) {
  if (resolveCache.size > 20) {
    const first = resolveCache.keys().next().value;
    resolveCache.delete(first);
  }
  resolveCache.set(key, { ts: Date.now(), value });
}

function looksLikeXml(text, contentType = '') {
  if (/xml/i.test(contentType)) return true;
  const t = String(text || '').trimStart();
  return /^<\?xml/i.test(t) || /^<scene[\s>]/i.test(t) || /^<am-scene[\s>]/i.test(t);
}

function extractEmbeddedSceneXml(html) {
  const str = String(html || '');
  let m = str.match(/<am-scene[\s\S]*?<\/am-scene>/i);
  if (m && m[0] && m[0].length > 40) return `<?xml version="1.0" encoding="utf-8"?>\n${m[0]}`;
  m = str.match(/<scene[\s\S]*?<\/scene>/i);
  if (m && m[0] && m[0].length > 40) return `<?xml version="1.0" encoding="utf-8"?>\n${m[0]}`;
  return null;
}

function findXmlInObject(obj, depth = 0) {
  if (depth > 6 || obj == null) return null;
  if (typeof obj === 'string') {
    const s = obj.trim();
    if (s.length > 40 && (/^<\?xml/i.test(s) || /^<scene[\s>]/i.test(s) || /^<am-scene[\s>]/i.test(s))) {
      return s;
    }
    if (s.length > 200 && /<scene[\s>]/i.test(s)) {
      const m = s.match(/<scene[\s\S]*?<\/scene>/i);
      if (m && m[0].length > 40) return m[0];
    }
    return null;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const r = findXmlInObject(item, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof obj === 'object') {
    for (const v of Object.values(obj)) {
      const r = findXmlInObject(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function extractCandidateXmlUrls(html, baseUrl) {
  const urls = new Set();
  const str = String(html || '');
  const patterns = [
    /https?:\/\/[^\s"'<>]+\.xml(?:\?[^\s"'<>]*)?/gi,
    /https?:\/\/drive\.(?:google\.com|usercontent\.google\.com)\/[^\s"'<>]+/gi,
    /https?:\/\/[^\s"'<>]*(?:amxml|project|download|export)[^\s"'<>]*/gi,
  ];
  for (const pat of patterns) {
    for (const raw of str.match(pat) || []) {
      const cleanUrl = raw.replace(/\\u0026/g, '&').replace(/&amp;/g, '&').replace(/[\\"')}\]]+$/g, '');
      try {
        const abs = new URL(cleanUrl, baseUrl).href;
        if (/alightcreative\.com|drive\.(?:google\.com|usercontent\.google\.com)|\.xml/i.test(abs)) {
          urls.add(abs);
        }
      } catch {}
    }
  }
  return [...urls].slice(0, 6);
}

async function downloadGoogleDriveXml(url) {
  const fileId = extractGoogleDriveFileId(url);
  if (!fileId) {
    throw Object.assign(
      new Error('Link Google Drive tidak valid. Format: /file/d/ID, /open?id=ID, /uc?id=ID.'),
      { status: 400 }
    );
  }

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

  if (ct.includes('text/html')) {
    const m =
      text.match(/https:\/\/drive\.(?:google\.com|usercontent\.google\.com)\/[^\s"'<>]+(?:confirm=[^&"'\s]+)[^\s"'<>]*/i) ||
      text.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/);
    if (m) {
      const confirmUrl = m[0].replace(/&amp;/g, '&');
      const r2 = await fetchWithRetry(confirmUrl, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        redirect: 'follow',
      }, { retries: 2, timeoutMs: 90000 });
      text = await r2.text();
    }
  }

  if (!looksLikeXml(text, ct)) {
    throw Object.assign(new Error('Google Drive tidak mengembalikan XML'), {
      status: 422,
      hint: 'Pastikan: (1) File di Google Drive adalah XML Alight Motion, (2) Sharing diatur "Anyone with the link".',
      preview: text.slice(0, 200),
    });
  }
  return text;
}

function buildSyntheticParsedFromAmMeta(am, fallbackUrl) {
  const w = Number(am.width) || 1080;
  const h = Number(am.height) || 1920;
  const dur = Number(am.durationSeconds) || 5;
  const slots = Array.isArray(am.slots) ? am.slots : [];
  const media = slots.map((s, idx) => {
    const sw = Number(s.width) || w;
    const sh = Number(s.height) || h;
    const startMs = Number(((s.startSeconds ?? 0) * 1000)) || 0;
    const durMs = s.durationSeconds ? Number(s.durationSeconds) * 1000 : dur * 1000;
    return {
      index: idx + 1,
      id: s.key || `slot-${idx + 1}`,
      category: s.type === 'video' ? 'video' : 'image',
      width: sw,
      height: sh,
      layer: {
        startTimeMs: startMs,
        endTimeMs: startMs + Math.max(300, durMs),
        transform: {
          x: w / 2,
          y: h / 2,
          scaleX: Math.max(5, (sw / w) * 100),
          scaleY: Math.max(5, (sh / h) * 100),
          rotation: 0,
          opacity: 100,
          keyframes: {},
        },
      },
    };
  });

  return {
    scene: {
      title: am.title || 'Alight Motion Template',
      width: w,
      height: h,
      fps: Number(am.fps) || 30,
      durationSec: dur,
      ratio: am.ratio || extractAspect(w, h) || '9:16',
      bgcolor: '000000',
    },
    media,
    texts: (am.texts || []).map((t, i) => ({
      index: i + 1,
      id: t.key || `text-${i + 1}`,
      text: t.text || '',
      startTimeMs: Number(((t.startSeconds ?? 0) * 1000)) || 0,
      endTimeMs: dur * 1000,
    })),
    sourceUrl: fallbackUrl || am.sourceUrl || null,
  };
}

async function resolveAmXmlOrTemplate(rawUrl, onLog) {
  const cleaned = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(cleaned)) {
    throw Object.assign(new Error('URL http/https wajib diisi'), { status: 400 });
  }

  const cached = cacheGet(`resolve:${cleaned}`);
  if (cached) {
    onLog?.('Menggunakan cache hasil resolve URL.');
    return cached;
  }

  const logFn = (m) => onLog?.(m);
  let result;

  // 1) Templateviral page URL
  if (/templateviral\.web\.id/i.test(cleaned)) {
    const m = cleaned.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
    if (m) {
      const details = await fetchTemplateDetails(m[1]);
      result = { mode: 'template', templateId: String(m[1]), details };
      cacheSet(`resolve:${cleaned}`, result);
      return result;
    }
  }

  // 2) Google Drive
  if (/drive\.(google\.com|usercontent\.google\.com)/i.test(cleaned)) {
    logFn('Mengambil XML dari Google Drive…');
    const xml = await downloadGoogleDriveXml(cleaned);
    result = { mode: 'xml', parsed: parseAmXmlString(xml, 'from-gdrive.xml') };
    cacheSet(`resolve:${cleaned}`, result);
    return result;
  }

  const norm = normalizeCreateUrl(cleaned);
  const isAmUrl =
    /alight\.link|alight\.page\.link|alightcreative\.com/i.test(cleaned) ||
    (norm && norm.app === 'alight-motion');
  const isDirectXmlUrl = /\.xml(\?|#|$)/i.test(cleaned);

  // 3) Social / CapCut -> import to template
  if (norm && (norm.kind === 'social' || (norm.kind === 'template' && norm.app === 'capcut'))) {
    logFn(`Mengimpor link ${norm.platform || norm.app || 'template'}…`);
    const imported = await createFromUrl(norm.url, { pick: 1, timeout: 30 }, logFn);
    if (imported?.id) {
      const details = imported.slots !== undefined && imported.title !== undefined
        ? await fetchTemplateDetails(imported.id).catch(() => null)
        : null;
      result = { mode: 'template', templateId: String(imported.id), details };
      cacheSet(`resolve:${cleaned}`, result);
      return result;
    }
    throw Object.assign(
      new Error(imported?.message || 'Gagal mengimpor link menjadi template.'),
      { status: 422, triedImport: true }
    );
  }

  // 4) Prioritas: resolver langsung Alight Motion/XML via modul templateviral.mjs
  if (isAmUrl || isDirectXmlUrl) {
    try {
      const tv = await getTV();
      if (typeof tv.resolveAlightMotionDirect === 'function') {
        logFn('Meresolve link Alight Motion/XML via modul templateviral…');
        const am = await tv.resolveAlightMotionDirect(cleaned);
        if (am && am.xml && String(am.xml).trim().length > 40) {
          logFn('XML Alight Motion berhasil diekstrak, memparse…');
          const parsed = parseAmXmlString(am.xml, am.sourceUrl || 'alight-motion.xml');
          result = { mode: 'xml', parsed, sourceUrl: am.sourceUrl || cleaned };
          cacheSet(`resolve:${cleaned}`, result);
          return result;
        }
        if (am && Array.isArray(am.slots) && am.slots.length) {
          logFn('XML penuh tidak tersedia; membuat skema slot dari metadata Alight Motion…');
          const parsed = buildSyntheticParsedFromAmMeta(am, am.sourceUrl || cleaned);
          result = { mode: 'xml', parsed, sourceUrl: am.sourceUrl || cleaned };
          cacheSet(`resolve:${cleaned}`, result);
          return result;
        }
      }
    } catch (tvErr) {
      logFn(`Resolver modul gagal: ${tvErr.message}. Mencoba fetch langsung…`);
    }
  }

  // 5) Direct fetch fallback (HTML / XML / embedded XML / candidate URLs)
  logFn(`Mengambil URL: ${cleaned.slice(0, 90)}…`);
  let res;
  try {
    res = await fetchWithRetry(cleaned, {
      headers: { accept: 'application/xml, text/xml, application/json, text/html, */*' },
      redirect: 'follow',
    }, { retries: 2, timeoutMs: isAmUrl ? 18000 : 45000 });
  } catch (err) {
    if (isAmUrl) {
      throw Object.assign(
        new Error(`Gagal fetch link Alight Motion: ${err.message}`),
        {
          status: 422,
          hint: 'Buka project di Alight Motion → Export → XML → simpan file .xml → upload di Opsi A (Upload File XML).',
        }
      );
    }
    throw Object.assign(new Error(`Gagal fetch URL: ${err.message}`), { status: 502 });
  }

  const finalUrl = res.url || cleaned;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();

  if (looksLikeXml(text, ct)) {
    logFn('XML langsung terdeteksi.');
    result = { mode: 'xml', parsed: parseAmXmlString(text, new URL(finalUrl).hostname) };
    cacheSet(`resolve:${cleaned}`, result);
    return result;
  }

  if (ct.includes('json') || /^\s*[\[{]/.test(text)) {
    try {
      const json = JSON.parse(text);
      const xml = findXmlInObject(json);
      if (xml) {
        logFn('XML ditemukan di dalam respons JSON.');
        result = { mode: 'xml', parsed: parseAmXmlString(xml, 'json-embedded.xml') };
        cacheSet(`resolve:${cleaned}`, result);
        return result;
      }
    } catch {}
  }

  const embedded = extractEmbeddedSceneXml(text);
  if (embedded) {
    logFn('XML tertanam ditemukan di dalam halaman.');
    result = { mode: 'xml', parsed: parseAmXmlString(embedded, 'embedded-am.xml') };
    cacheSet(`resolve:${cleaned}`, result);
    return result;
  }

  const candidates = extractCandidateXmlUrls(text, finalUrl);
  for (const cand of candidates) {
    try {
      if (/drive\.(google\.com|usercontent\.google\.com)/i.test(cand)) {
        const xml = await downloadGoogleDriveXml(cand);
        logFn('XML ditemukan via link Google Drive di halaman.');
        result = { mode: 'xml', parsed: parseAmXmlString(xml, 'from-gdrive-link.xml') };
        cacheSet(`resolve:${cleaned}`, result);
        return result;
      }
      const rc = await fetchWithRetry(cand, {
        headers: { accept: 'application/xml, text/xml, */*' },
        redirect: 'follow',
      }, { retries: 1, timeoutMs: 15000 });
      const cct = (rc.headers.get('content-type') || '').toLowerCase();
      const ctext = await rc.text();
      if (looksLikeXml(ctext, cct)) {
        logFn('XML ditemukan via kandidat URL di halaman.');
        result = { mode: 'xml', parsed: parseAmXmlString(ctext, new URL(cand).hostname) };
        cacheSet(`resolve:${cleaned}`, result);
        return result;
      }
    } catch {}
  }

  // 6) Untuk link Alight Motion tanpa XML: JANGAN panggil createFromUrl (menyebabkan 404).
  if (isAmUrl) {
    throw Object.assign(
      new Error('Link Alight Motion tidak dapat diekstrak menjadi XML secara langsung.'),
      {
        status: 422,
        triedImport: false,
        hint:
          'Cara yang pasti berhasil: buka project di Alight Motion → Export → pilih XML → simpan file .xml → ' +
          'upload file XML tersebut di Opsi A (Upload File XML) pada website ini. ' +
          'Alternatif: gunakan direct link file .xml atau link Google Drive publik.',
      }
    );
  }

  throw Object.assign(
    new Error('URL tidak mengembalikan XML Alight Motion yang valid'),
    {
      status: 422,
      hint:
        'Gunakan direct link file .xml, link Google Drive publik, atau upload file XML dari Alight Motion. ' +
        'Link halaman AM yang membutuhkan login/aplikasi tidak bisa diambil langsung sebagai XML.',
      preview: text.slice(0, 240),
    }
  );
}

// ─── resolveReference: ID/URL/XML/AM/social -> template or parsed XML ──
async function resolveReference(input, onLog) {
  const raw = String(input ?? '').trim();
  if (!raw) throw Object.assign(new Error('Input wajib diisi'), { status: 400 });

  if (/^<\?xml/i.test(raw) || /^<scene[\s>]/i.test(raw) || /^<am-scene[\s>]/i.test(raw)) {
    return { type: 'xml', parsed: parseAmXmlString(raw, 'pasted.xml') };
  }

  if (/^\d+$/.test(raw)) {
    return { type: 'template', id: raw };
  }

  if (/templateviral\.web\.id/i.test(raw)) {
    const m = raw.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
    if (m) return { type: 'template', id: m[1] };
  }

  const norm = normalizeCreateUrl(raw);
  const isAmInput =
    /alight\.link|alight\.page\.link|alightcreative\.com/i.test(raw) ||
    (norm && norm.app === 'alight-motion');
  const isXmlOrDrive =
    /\.xml(\?|#|$)/i.test(raw) ||
    /drive\.(google\.com|usercontent\.google\.com)/i.test(raw);

  // Alight Motion / XML / Google Drive -> resolve ke XML (bukan templateviral import)
  if (isAmInput || isXmlOrDrive) {
    try {
      const res = await resolveAmXmlOrTemplate(norm?.url || raw, onLog);
      if (res.mode === 'xml') {
        return { type: 'xml', parsed: res.parsed, sourceUrl: res.sourceUrl || norm?.url || raw };
      }
      if (res.mode === 'template') {
        return { type: 'template', id: String(res.templateId), details: res.details };
      }
    } catch (err) {
      // Jangan fallback ke createFromUrl untuk AM/XML/GDrive; lempar error 422 yang informatif.
      throw err;
    }
  }

  if (norm) {
    if (norm.kind === 'social' || (norm.kind === 'template' && norm.app === 'capcut')) {
      const created = await createFromUrl(norm.url, { pick: 1, timeout: 30 }, onLog);
      if (created?.id) {
        const details = await fetchTemplateDetails(created.id).catch(() => null);
        return { type: 'template', id: String(created.id), details };
      }
      throw Object.assign(
        new Error(created?.message || 'Gagal mengimpor link menjadi template.'),
        { status: 422 }
      );
    }
  }

  // Fallback terakhir hanya untuk URL umum non-AM
  try {
    const res = await resolveAmXmlOrTemplate(raw, onLog);
    if (res.mode === 'xml') return { type: 'xml', parsed: res.parsed, sourceUrl: raw };
    if (res.mode === 'template') return { type: 'template', id: String(res.templateId), details: res.details };
  } catch (err) {
    if (!isAmInput && !isXmlOrDrive) {
      try {
        const created = await createFromUrl(raw, { pick: 1, timeout: 25 }, onLog);
        if (created?.id) {
          const details = await fetchTemplateDetails(created.id).catch(() => null);
          return { type: 'template', id: String(created.id), details };
        }
      } catch {}
    }
    throw err;
  }

  throw Object.assign(
    new Error('Input tidak dikenali sebagai ID template, URL XML, Google Drive, atau link Alight Motion/CapCut.'),
    { status: 400 }
  );
}

function parsedXmlToPseudoDetails(parsed, inputUrl) {
  const imageMedia = (parsed.media || []).filter((m) => m.category !== 'audio');
  const slots = imageMedia.map((m, idx) => ({
    index: idx + 1,
    key: m.id || `media_${m.index || idx + 1}`,
    type: m.category || 'image',
    width: m.width || parsed.scene.width,
    height: m.height || parsed.scene.height,
    ratio: extractAspect(m.width || parsed.scene.width, m.height || parsed.scene.height),
    startSec: Number((((m.layer && m.layer.startTimeMs) || 0) / 1000).toFixed(3)),
  }));
  return {
    id: inputUrl || 'xml-source',
    title: parsed.scene.title || '(XML Alight Motion)',
    app: 'alight-motion',
    engine: 'am',
    tier: 'free',
    needsLogin: false,
    ratio: parsed.scene.ratio,
    width: parsed.scene.width,
    height: parsed.scene.height,
    fps: parsed.scene.fps,
    duration_s: parsed.scene.durationSec,
    slotCount: slots.length,
    slots,
    author: null,
    url: inputUrl || null,
    thumbnailUrl: null,
    previewUrl: null,
    xmlMode: true,
    parsed,
  };
}

// ─── Cloud export helpers (v2 + plain fallback) ───────────────────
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
  return {
    width: outW,
    height: outH,
    fps: outFps,
    bitrate: computeBitrate(outW, outH, outFps),
    audioBitrate: 192_000,
  };
}

async function uploadBlobRobust(tv, sha, buf, referer, onProgress) {
  let state = null;
  if (tv) {
    try { state = await tv.blobPart(sha); } catch {}
  }
  if (!state) {
    try {
      const { data } = await plainFetchJson(`${BASE_URL}/api/render/blobs/${encodeURIComponent(sha)}/part`, {
        headers: { referer },
      }, { retries: 1, timeoutMs: 15000 });
      state = data;
    } catch {}
  }
  if (state?.done) {
    onProgress?.(buf.length);
    return;
  }

  const tryPutFull = async (partBuf) => {
    if (tv) {
      try { return await tv.blobPut(sha, partBuf, 0, null); } catch {}
    }
    return await plainPutBlob(sha, partBuf, 0, null, referer);
  };

  const tryPutChunk = async (offset, total, partBuf) => {
    if (tv) {
      try { return await tv.blobPut(sha, partBuf, offset, total); } catch {}
    }
    return await plainPutBlob(sha, partBuf, offset, total, referer);
  };

  if (!state) {
    const res = await tryPutFull(buf);
    if (res?.done || !res?.have || Number(res.have) >= buf.length) {
      onProgress?.(buf.length);
      return;
    }
    let have = Number(res.have) || 0;
    const CHUNK = 8 * 1024 * 1024;
    while (have < buf.length) {
      const end = Math.min(buf.length, have + CHUNK);
      const rr = await tryPutChunk(have, buf.length, buf.subarray(have, end));
      if (rr?.done) break;
      have = Number(rr?.have) || end;
      onProgress?.(have);
    }
    onProgress?.(buf.length);
    return;
  }

  let have = Number(state.have) || 0;
  const CHUNK = 8 * 1024 * 1024;
  while (have < buf.length) {
    const end = Math.min(buf.length, have + CHUNK);
    const rr = await tryPutChunk(have, buf.length, buf.subarray(have, end));
    if (rr?.done) break;
    have = Number(rr?.have) || end;
    onProgress?.(have);
  }
  onProgress?.(buf.length);
}

async function exportViaCloud(details, photoFiles, outPath, flags, onLog) {
  const referer = details.url || `${BASE_URL}/id`;
  let tv = null;
  try { tv = await getTV(); } catch (e) { log('export', `TV module unavailable: ${e.message}`); }

  onLog?.('Mengecek status cloud render…');
  let status = null;
  if (tv) {
    try { status = await tv.renderStatus(); } catch {}
  }
  if (!status) {
    const { data } = await plainFetchJson(`${BASE_URL}/api/render/status`, { headers: { referer } }, { retries: 1, timeoutMs: 10000 });
    status = {
      cloudRenderEnabled: Boolean(data.enabled),
      userExportEnabled: Boolean(data.userExport),
      adminPreview: Boolean(data.adminPreview),
      workers: data.workers,
      queued: data.queued,
    };
  }
  if (!status.userExportEnabled) {
    throw Object.assign(
      new Error('Cloud render untuk guest tidak aktif di server templateviral. Gunakan tab XML untuk render lokal via FFmpeg.'),
      { cloudUnavailable: true, code: 'CLOUD_LOCKED', status: 403 }
    );
  }

  const slots = (details.slots || []).map((slot, idx) => {
    const filePath = photoFiles[idx] || photoFiles[photoFiles.length - 1];
    const buf = fs.readFileSync(filePath);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const dims = readImageDimensions(buf, {
      width: slot.width || details.width || 1080,
      height: slot.height || details.height || 1080,
    });
    const origName = path.basename(photoFiles[idx] || filePath);
    return {
      key: slot.key,
      buf,
      sha,
      name: origName,
      type: getMimeType(origName),
      info: { width: dims.width, height: dims.height, kind: 'photo' },
    };
  });

  if (!slots.length) {
    throw Object.assign(
      new Error('Template tidak memiliki slot yang bisa diisi dari cloud. Gunakan tab XML untuk render lokal.'),
      { status: 422 }
    );
  }

  onLog?.('Mengecek SHA-256 di server…');
  let check = null;
  if (tv) {
    try { check = await tv.blobCheck(slots.map((s) => s.sha)); } catch {}
  }
  if (!check) {
    const { data } = await plainFetchJson(`${BASE_URL}/api/render/blobs/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL, referer },
      body: JSON.stringify({ hashes: slots.map((s) => s.sha) }),
    }, { retries: 2, timeoutMs: 20000 });
    check = data;
  }

  const missing = new Set(Array.isArray(check?.missing) ? check.missing : []);
  const toUpload = slots.filter((s) => missing.has(s.sha));

  if (toUpload.length) {
    onLog?.(`Mengupload ${toUpload.length} foto baru…`);
    const done = new Set();
    for (const item of toUpload) {
      if (done.has(item.sha)) continue;
      await uploadBlobRobust(tv, item.sha, item.buf, referer, () => {});
      done.add(item.sha);
      onLog?.(`Tersimpan: ${item.name} (${(item.buf.length / 1024).toFixed(1)} KB)`);
    }
  }

  const output = buildOutputConfig(details, flags);
  const slotsPayload = {};
  for (const s of slots) {
    slotsPayload[s.key] = {
      sha: s.sha,
      kind: 'photo',
      info: s.info,
      crop: null,
      trimStartSec: 0,
      volume: 1,
      type: s.type,
      name: s.name,
    };
  }

  onLog?.(`Mengirim job render (${output.width}×${output.height} @ ${output.fps}fps)…`);
  const payload = {
    templateId: details.id,
    mode: 'export',
    output,
    slots: slotsPayload,
    texts: {},
  };

  let job = null;
  if (tv) {
    try { job = await tv.renderSubmit(payload); } catch (e) { log('export', `tv renderSubmit failed: ${e.message}`); }
  }
  if (!job) {
    const { data } = await plainFetchJson(`${BASE_URL}/api/render/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE_URL, referer },
      body: JSON.stringify(payload),
    }, { retries: 1, timeoutMs: 30000 });
    job = data;
  }
  if (!job?.id) throw new Error('Server tidak mengembalikan job ID.');
  onLog?.(`Job dibuat: ${job.id}`);

  const deadline = Date.now() + flags.timeout * 1000;
  let finalState = null;
  while (Date.now() < deadline) {
    await sleep(2500);
    try {
      let data = null;
      if (tv) {
        try { data = await tv.renderJob(job.id); } catch {}
      }
      if (!data) {
        const r = await plainFetchJson(`${BASE_URL}/api/render/jobs/${encodeURIComponent(job.id)}`, {
          headers: { referer },
        }, { retries: 1, timeoutMs: 15000 });
        data = r.data;
      }
      if (data.state === 'done') {
        finalState = data;
        break;
      }
      if (data.state === 'failed') throw new Error(data.error || 'Render gagal.');
      if (data.progress !== undefined) {
        const pct = Math.round((Number(data.progress) || 0) * 100);
        onLog?.(`Progress: ${pct}%`);
      }
    } catch (err) {
      if (String(err.message).includes('Render gagal')) throw err;
    }
  }
  if (!finalState) throw new Error(`Timeout menunggu hasil render (${flags.timeout}s)`);

  onLog?.('Mengunduh hasil…');
  let videoBuf = null;
  if (tv) {
    try { videoBuf = await tv.renderResult(job.id); } catch (e) { log('export', `tv renderResult failed: ${e.message}`); }
  }
  if (!videoBuf || !videoBuf.length) {
    const res = await fetchWithRetry(
      `${BASE_URL}/api/render/jobs/${encodeURIComponent(job.id)}/result`,
      { headers: { referer } },
      { retries: 2, timeoutMs: Math.max(60000, flags.timeout * 1000) }
    );
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      let msg = `Download gagal: HTTP ${res.status}`;
      try { msg = JSON.parse(buf.toString()).error || msg; } catch {}
      throw new Error(msg);
    }
    videoBuf = buf;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, videoBuf);

  return {
    bytes: videoBuf.length,
    width: finalState.meta?.width || output.width,
    height: finalState.meta?.height || output.height,
    fps: finalState.meta?.fps || output.fps,
  };
}

// ─── FFmpeg renderer ──────────────────────────────────────────────
function sanitizeHexColor(color, fallback = '000000') {
  const c = String(color || '').replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(c)) return c;
  if (/^[0-9a-fA-F]{3}$/.test(c)) return c[0] + c[0] + c[1] + c[1] + c[2] + c[2];
  return fallback;
}
function numSafe(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function buildPiecewiseExpr(keyframes, defaultVal, timeScale = 1000) {
  const kfs = Array.isArray(keyframes) ? keyframes.filter(Boolean) : [];
  if (!kfs.length) return String(numSafe(defaultVal));
  const pts = kfs
    .map((k) => ({ t: numSafe(k.t, 0) / timeScale, v: Number(String(k.v).split(',')[0]) }))
    .filter((p) => Number.isFinite(p.v));
  if (!pts.length) return String(numSafe(defaultVal));
  if (pts.length === 1) return String(pts[0].v);
  let expr = String(pts[pts.length - 1].v);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i];
    const b = pts[i + 1];
    const dt = Math.max(0.0001, b.t - a.t);
    const interp = `(${a.v}+(${b.v}-${a.v})*(t-${a.t})/${dt})`;
    expr = `if(lt(t,${b.t}),${interp},${expr})`;
  }
  return `if(lt(t,${pts[0].t}),${pts[0].v},${expr})`;
}

async function ensureFfmpeg() {
  let bin = FFMPEG_PATH || 'ffmpeg';
  if (bin && bin !== 'ffmpeg') {
    if (!fs.existsSync(bin)) {
      bin = 'ffmpeg';
    } else {
      try {
        fs.accessSync(bin, fs.constants.X_OK);
      } catch {
        try { fs.chmodSync(bin, 0o755); } catch {}
      }
    }
  }
  return bin;
}

function runFfmpeg(args, timeoutMs = 52000) {
  return new Promise(async (resolve, reject) => {
    let bin;
    try {
      bin = await ensureFfmpeg();
    } catch (e) {
      return reject(new Error(`FFmpeg tidak tersedia: ${e.message}`));
    }
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('FFmpeg timeout'));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Gagal menjalankan FFmpeg (${bin}): ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`FFmpeg exit ${code}: ${stderr.slice(-900)}`));
    });
  });
}

async function renderAmXmlToVideo({ parsed, photoMap, audioFile, audioVolume = 1, res = 0, fps = 0, onLog }) {
  const logFn = (m) => onLog?.(m);
  const sceneW = parsed.scene.width || 1080;
  const sceneH = parsed.scene.height || 1920;
  const rawDuration = parsed.scene.durationSec || 5;
  const maxDuration = IS_VERCEL ? 20 : 60;
  const durationSec = Math.max(0.5, Math.min(maxDuration, rawDuration));
  if (rawDuration > durationSec) {
    logFn(`Durasi XML ${rawDuration.toFixed(1)}s dipotong menjadi ${durationSec}s agar selesai dalam batas waktu server.`);
  }

  const srcFps = parsed.scene.fps || 30;
  const shortSide = Math.min(sceneW, sceneH);
  let targetRes = Number(res) > 0 ? Number(res) : shortSide;
  if (IS_VERCEL) {
    const maxShort = durationSec > 18 ? 540 : durationSec > 10 ? 720 : 1080;
    targetRes = Math.min(targetRes, maxShort);
  }
  const scale = targetRes < shortSide ? targetRes / shortSide : 1;
  const outW = Math.max(2, Math.round(sceneW * scale) & ~1);
  const outH = Math.max(2, Math.round(sceneH * scale) & ~1);
  let outFps = Number(fps) > 0 ? Math.min(60, Math.max(15, Number(fps))) : Math.min(60, Math.max(15, srcFps));
  if (IS_VERCEL && durationSec > 18) outFps = Math.min(outFps, 24);
  const bgHex = sanitizeHexColor(parsed.scene.bgcolor, '000000');

  const renderLayers = [];
  for (const m of parsed.media || []) {
    const file = photoMap.get(m.index) || photoMap.get(String(m.index));
    if (!file || m.category === 'audio') continue;
    const origName = file.originalname || file.name || file.path || '';
    const ext = path.extname(origName).toLowerCase();
    const isImage = (file.mimetype || '').startsWith('image/') || IMAGE_EXTS.has(ext) || !VIDEO_EXTS.has(ext);
    const layer = m.layer || {};
    const tr = layer.transform || {
      x: sceneW / 2, y: sceneH / 2, scaleX: 100, scaleY: 100, rotation: 0, opacity: 100, keyframes: {},
    };
    const startSec = Math.max(0, (layer.startTimeMs ?? 0) / 1000);
    const endSec = Math.min(durationSec, layer.endTimeMs ? layer.endTimeMs / 1000 : durationSec);
    if (startSec >= durationSec) continue;
    renderLayers.push({
      media: m,
      file,
      isImage,
      startSec,
      endSec: Math.max(startSec + 0.05, endSec),
      transform: tr,
    });
  }
  if (!renderLayers.length) {
    throw new Error('Minimal 1 foto harus diunggah untuk slot media pada XML.');
  }

  const outPath = path.join(OUTPUT_DIR, `amxml-${crypto.randomBytes(6).toString('hex')}.mp4`);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const buildArgs = (crf = 23, maxScale = 1) => {
    const W = Math.max(2, Math.round(outW * maxScale) & ~1);
    const H = Math.max(2, Math.round(outH * maxScale) & ~1);
    const args = ['-y'];
    args.push('-f', 'lavfi', '-i', `color=c=0x${bgHex}:s=${W}x${H}:r=${outFps}:d=${durationSec}`);

    let inputIdx = 1;
    for (const lyr of renderLayers) {
      if (lyr.isImage) {
        args.push('-loop', '1', '-framerate', String(outFps), '-t', String(durationSec), '-i', lyr.file.path);
      } else {
        args.push('-stream_loop', '-1', '-i', lyr.file.path);
      }
      lyr._inputIdx = inputIdx++;
    }

    let audioIdx = -1;
    if (audioFile) {
      args.push('-i', audioFile.path);
      audioIdx = inputIdx++;
    }

    const fc = ['[0:v]format=yuv420p[bg0]'];
    let lastLabel = 'bg0';

    renderLayers.forEach((lyr, i) => {
      const tr = lyr.transform;
      const kfs = tr.keyframes || {};
      const fitScale = Math.min(W / sceneW, H / sceneH);
      const baseSX = numSafe(tr.scaleX, 100) / 100;
      const baseSY = numSafe(tr.scaleY, 100) / 100;
      const hasScaleKf = Array.isArray(kfs.scale) && kfs.scale.length > 1;
      const hasRotKf = Array.isArray(kfs.rotation) && kfs.rotation.length > 1;
      const hasOpKf = Array.isArray(kfs.opacity) && kfs.opacity.length > 1;
      const hasLocKf = Array.isArray(kfs.location) && kfs.location.length > 1;

      let scaleXExpr;
      let scaleYExpr;
      if (hasScaleKf) {
        const sxKfs = kfs.scale.map((k) => ({
          t: k.t,
          v: `${Number(String(k.v).split(',')[0]) * fitScale}`,
        }));
        const syKfs = kfs.scale.map((k) => {
          const parts = String(k.v).split(',');
          const v = parts[1] !== undefined ? Number(parts[1]) : Number(parts[0]);
          return { t: k.t, v: `${v * fitScale}` };
        });
        scaleXExpr = buildPiecewiseExpr(sxKfs, baseSX * fitScale * 100);
        scaleYExpr = buildPiecewiseExpr(syKfs, baseSY * fitScale * 100);
      } else {
        scaleXExpr = String(baseSX * fitScale * 100);
        scaleYExpr = String(baseSY * fitScale * 100);
      }

      if (hasScaleKf) {
        fc.push(`[${lyr._inputIdx}:v]scale=w='max(2,trunc(iw*(${scaleXExpr})/100))':h='max(2,trunc(ih*(${scaleYExpr})/100))':eval=frame,format=rgba[sc${i}]`);
      } else {
        fc.push(`[${lyr._inputIdx}:v]scale=w='max(2,trunc(iw*(${scaleXExpr})/100))':h='max(2,trunc(ih*(${scaleYExpr})/100))',format=rgba[sc${i}]`);
      }

      const rotVal = numSafe(tr.rotation, 0);
      if (hasRotKf || Math.abs(rotVal) > 0.001) {
        const rotExpr = hasRotKf
          ? buildPiecewiseExpr(kfs.rotation.map((k) => ({ t: k.t, v: Number(k.v) })), rotVal)
          : String(rotVal);
        fc.push(`[sc${i}]rotate='(${rotExpr})*PI/180':ow=rotw(iw):oh=roth(ih):c=none${hasRotKf ? ':eval=frame' : ''}[r${i}]`);
      } else {
        fc.push(`[sc${i}]null[r${i}]`);
      }

      const opVal = numSafe(tr.opacity, 100);
      if (hasOpKf || Math.abs(opVal - 100) > 0.01) {
        const opExpr = hasOpKf
          ? buildPiecewiseExpr(kfs.opacity.map((k) => ({ t: k.t, v: Number(k.v) })), opVal)
          : String(opVal);
        fc.push(`[r${i}]colorchannelmixer=aa='max(0,min(1,(${opExpr})/100))'[rot${i}]`);
      } else {
        fc.push(`[r${i}]null[rot${i}]`);
      }

      if (hasLocKf) {
        const xKfs = kfs.location.map((k) => ({
          t: k.t,
          v: Number(String(k.v).split(',')[0]) * fitScale,
        }));
        const yKfs = kfs.location.map((k) => ({
          t: k.t,
          v: Number(String(k.v).split(',')[1] ?? sceneH / 2) * fitScale,
        }));
        const xExpr = buildPiecewiseExpr(xKfs, numSafe(tr.x, sceneW / 2) * fitScale);
        const yExpr = buildPiecewiseExpr(yKfs, numSafe(tr.y, sceneH / 2) * fitScale);
        fc.push(`[${lastLabel}][rot${i}]overlay=x='(${xExpr})-overlay_w/2':y='(${yExpr})-overlay_h/2':eval=frame:enable='between(t,${lyr.startSec.toFixed(3)},${lyr.endSec.toFixed(3)})'[v${i}]`);
      } else {
        const x = Math.round(numSafe(tr.x, sceneW / 2) * fitScale);
        const y = Math.round(numSafe(tr.y, sceneH / 2) * fitScale);
        fc.push(`[${lastLabel}][rot${i}]overlay=x='${x}-overlay_w/2':y='${y}-overlay_h/2':enable='between(t,${lyr.startSec.toFixed(3)},${lyr.endSec.toFixed(3)})'[v${i}]`);
      }
      lastLabel = `v${i}`;
    });

    if (audioIdx >= 0) {
      const vol = Math.max(0, Math.min(4, Number(audioVolume) || 1));
      fc.push(`[${audioIdx}:a]volume=${vol},apad[aout]`);
    }

    args.push('-filter_complex', fc.join(';'));
    args.push('-map', `[${lastLabel}]`);
    if (audioIdx >= 0) {
      args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-t', String(durationSec));
    } else {
      args.push('-an', '-t', String(durationSec));
    }
    const preset = IS_VERCEL ? 'ultrafast' : 'veryfast';
    args.push(
      '-c:v', 'libx264',
      '-preset', preset,
      '-crf', String(crf),
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-max_muxing_queue_size', '1024',
      outPath
    );
    return args;
  };

  const MAX_SAFE_BYTES = IS_VERCEL ? 3_000_000 : 15_000_000;
  const attempts = [
    { crf: 23, scale: 1 },
    { crf: 30, scale: 0.8 },
    { crf: 34, scale: 0.65 },
    { crf: 38, scale: 0.5 },
  ];
  let lastResult = null;

  for (const a of attempts) {
    safeUnlink(outPath);
    const W = Math.max(2, Math.round(outW * a.scale) & ~1);
    const H = Math.max(2, Math.round(outH * a.scale) & ~1);
    logFn(`Merender video ${W}×${H} @ ${outFps}fps (${durationSec.toFixed(1)}s) CRF ${a.crf}…`);
    try {
      await runFfmpeg(buildArgs(a.crf, a.scale), IS_VERCEL ? 52000 : 180000);
    } catch (err) {
      throw Object.assign(
        new Error(`Render FFmpeg gagal: ${err.message}`),
        { status: 500, hint: 'Coba turunkan Resolusi/FPS atau durasi video.' }
      );
    }
    const stat = fs.statSync(outPath);
    lastResult = {
      outPath,
      bytes: stat.size,
      width: W,
      height: H,
      fps: outFps,
      durationSec,
    };
    if (stat.size <= MAX_SAFE_BYTES) break;
    logFn(`Ukuran ${(stat.size / 1024 / 1024).toFixed(2)} MB melebihi batas respons, mengompres ulang…`);
  }

  if (!lastResult || !fs.existsSync(lastResult.outPath)) {
    throw new Error('FFmpeg tidak menghasilkan file output.');
  }
  if (IS_VERCEL && lastResult.bytes > 3_300_000) {
    safeUnlink(lastResult.outPath);
    throw Object.assign(
      new Error('Ukuran video melebihi batas respons Vercel (base64). Turunkan resolusi/FPS/durasi.'),
      { status: 413, code: 'VIDEO_TOO_LARGE' }
    );
  }
  return lastResult;
}

// ─── Express App ──────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: `${MAX_BODY_MB}mb` }));
app.use(express.urlencoded({ extended: true, limit: `${MAX_BODY_MB}mb` }));

// Normalisasi URL bila Vercel memberikan path hasil rewrite
app.use((req, res, next) => {
  const h = req.headers;
  const orig = h['x-original-url'] || h['x-forwarded-uri'] || h['x-vercel-original-path'] || h['x-rewrite-url'];
  if (typeof orig === 'string' && orig.startsWith('/api') && req.url !== orig) {
    req.url = orig;
    req.originalUrl = orig;
  }
  next();
});

const uploadAny = multer({
  dest: UPLOAD_DIR,
  limits: {
    fileSize: MAX_BODY_MB * 1024 * 1024,
    files: IS_VERCEL ? 18 : 40,
  },
});

// ─── Health / Diagnostic ──────────────────────────────────────────
function healthPayload() {
  return {
    ok: true,
    service: 'irgxymods',
    version: '6.4.0',
    node: process.version,
    vercel: IS_VERCEL,
    maxBodyMB: MAX_BODY_MB,
    ffmpeg: FFMPEG_PATH || 'ffmpeg',
    time: new Date().toISOString(),
  };
}

app.get('/api/health', (req, res) => res.json(healthPayload()));
app.get('/api', (req, res) => res.json(healthPayload()));

app.get('/api/diagnose', async (req, res) => {
  const checks = [];
  try {
    const tv = await getTV();
    const t0 = Date.now();
    await tv.listTemplates({ limit: 1 });
    checks.push({ name: 'templateviral API v2', ok: true, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: 'templateviral API v2', ok: false, error: e.message, code: e.code });
  }
  try {
    const { data } = await plainFetchJson(`${BASE_URL}/api/templates?limit=1`, { headers: { referer: `${BASE_URL}/id` } });
    checks.push({ name: 'templateviral plain API', ok: true, items: Array.isArray(data.items) ? data.items.length : 0 });
  } catch (e) {
    checks.push({ name: 'templateviral plain API', ok: false, error: e.message, status: e.status });
  }
  checks.push({ name: 'WebSocket', ok: typeof WebSocket === 'function' });
  checks.push({ name: 'FFmpeg', ok: Boolean(FFMPEG_PATH), note: FFMPEG_PATH || 'tidak ditemukan' });
  checks.push({ name: 'Filesystem', ok: true, note: `upload=${UPLOAD_DIR}, output=${OUTPUT_DIR}` });
  res.json({
    ok: checks.every((c) => c.ok),
    checks,
    vercel: IS_VERCEL,
    limits: { maxBodyMB: MAX_BODY_MB, maxFiles: IS_VERCEL ? 18 : 40 },
  });
});

// ─── Search ───────────────────────────────────────────────────────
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
    res.status(err.status || 500).json({ error: err.message, code: err.code || null, hint: err.hint || null });
  }
});

// ─── Handler Info bersama ─────────────────────────────────────────
async function handleInfo(req, res, input) {
  if (!input) return res.status(400).json({ error: 'Parameter input/id/url wajib diisi' });
  try {
    const resolved = await resolveReference(input);
    if (resolved.type === 'xml') {
      return res.json(parsedXmlToPseudoDetails(resolved.parsed, resolved.sourceUrl || String(input)));
    }
    const details = resolved.details || await fetchTemplateDetails(resolved.id);
    res.json({ ...details, resolvedFrom: 'template' });
  } catch (err) {
    res.status(err.status || 422).json({
      error: err.message,
      code: err.code || null,
      hint: err.hint || null,
      preview: err.preview || null,
    });
  }
}

app.get('/api/info', async (req, res) => {
  const input = req.query.input || req.query.id || req.query.url;
  return handleInfo(req, res, input);
});

app.get('/api/info/:input', async (req, res) => {
  let input = req.params.input || '';
  try { input = decodeURIComponent(input); } catch {}
  return handleInfo(req, res, input);
});

// Route wildcard untuk URL yang mengandung slash tanpa encode (mis. https://alightcreative.com/am/share/u/...)
app.get('/api/info/*', async (req, res) => {
  let input = req.params[0] || '';
  try { input = decodeURIComponent(input); } catch {}
  return handleInfo(req, res, input);
});

// ─── Create (NDJSON) ──────────────────────────────────────────────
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
    send({ type: 'error', error: err.message, code: err.code || null, status: err.status || null, hint: err.hint || null });
  } finally {
    res.end();
  }
});

// ─── Export (Template cloud OR XML local FFmpeg) ──────────────────
app.post('/api/export', uploadAny.any(), async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };
  const files = req.files || [];
  const cleanup = () => cleanupFiles(files);

  try {
    const body = req.body || {};
    const { templateId, res: resStr, fps: fpsStr, timeout: timeoutStr } = body;
    if (!templateId) { send({ type: 'error', error: 'templateId wajib diisi' }); cleanup(); res.end(); return; }

    const flags = {
      res: parseInt(resStr, 10) || 0,
      fps: parseInt(fpsStr, 10) || 0,
      timeout: Math.max(10, parseInt(timeoutStr, 10) || 180),
    };

    const extOf = (f) => path.extname(f.originalname || '').toLowerCase();
    const photoFiles = files.filter((f) =>
      IMAGE_EXTS.has(extOf(f)) || VIDEO_EXTS.has(extOf(f)) ||
      f.fieldname === 'photos' || /^photo_/i.test(f.fieldname || '')
    );
    const audioFile = files.find((f) =>
      f.fieldname === 'audio' || AUDIO_EXTS.has(extOf(f)) || (f.mimetype || '').startsWith('audio/')
    );

    if (!photoFiles.length) {
      send({ type: 'error', error: 'Minimal 1 foto wajib diupload' });
      cleanup();
      res.end();
      return;
    }

    send({ type: 'log', msg: `Meresolve template/reference: ${String(templateId).slice(0, 100)}…` });
    const resolved = await resolveReference(templateId, (msg) => send({ type: 'log', msg }));

    if (resolved.type === 'xml') {
      const parsed = resolved.parsed;
      send({ type: 'log', msg: 'Mode XML lokal: merender dengan FFmpeg…' });
      const nonAudioMedia = (parsed.media || []).filter((m) => m.category !== 'audio');
      if (!nonAudioMedia.length) {
        throw new Error('XML tidak memiliki <media> gambar/video yang bisa diisi foto. Gunakan XML dari project Alight Motion yang berisi foto.');
      }
      const photoMap = new Map();
      nonAudioMedia.forEach((m, i) => {
        const f = photoFiles[Math.min(i, photoFiles.length - 1)];
        if (f) photoMap.set(m.index, f);
      });

      const result = await renderAmXmlToVideo({
        parsed,
        photoMap,
        audioFile,
        audioVolume: Number(body.audioVolume) || 1,
        res: flags.res,
        fps: flags.fps,
        onLog: (msg) => send({ type: 'log', msg }),
      });
      const videoBuf = fs.readFileSync(result.outPath);
      safeUnlink(result.outPath);

      send({
        type: 'done',
        result: {
          templateId: 'xml-local',
          title: parsed.scene.title || 'XML Alight Motion',
          engine: 'am',
          slotsUsed: photoMap.size,
          bytes: videoBuf.length,
          width: result.width,
          height: result.height,
          fps: result.fps,
          durationSec: result.durationSec,
          fileName: `irgxmods-xml-${Date.now()}.mp4`,
        },
        video: videoBuf.toString('base64'),
      });
      cleanup();
      res.end();
      return;
    }

    // Template mode
    const details = resolved.details || await fetchTemplateDetails(resolved.id);
    if (details.needsLogin) {
      throw new Error('Template Pro memerlukan login akun Pro (tidak didukung di mode guest)');
    }

    let slotPhotos = photoFiles.slice();
    if (details.slotCount > 0) {
      while (slotPhotos.length < details.slotCount) {
        slotPhotos.push(slotPhotos[slotPhotos.length - 1]);
      }
      slotPhotos = slotPhotos.slice(0, details.slotCount);
    }

    const outPath = path.join(OUTPUT_DIR, `export-${crypto.randomBytes(6).toString('hex')}.mp4`);
    const result = await exportViaCloud(
      details,
      slotPhotos.map((f) => f.path),
      outPath,
      flags,
      (msg) => send({ type: 'log', msg })
    );
    const videoBuf = fs.readFileSync(outPath);
    safeUnlink(outPath);

    send({
      type: 'done',
      result: {
        templateId: details.id,
        title: details.title,
        engine: details.engine,
        slotsUsed: slotPhotos.length,
        bytes: videoBuf.length,
        width: result.width,
        height: result.height,
        fps: result.fps,
        fileName: `irgxymods-${details.id}.mp4`,
      },
      video: videoBuf.toString('base64'),
    });
  } catch (err) {
    let hint = err.hint || null;
    if (err.code === 'PRO_REQUIRED' || err.code === 'CLOUD_LOCKED' || err.cloudUnavailable) {
      hint = 'Cloud render untuk guest tidak aktif. Gunakan tab XML untuk upload file XML Alight Motion dan render lokal via FFmpeg.';
    }
    if (err.code === 'VIDEO_TOO_LARGE') {
      hint = 'Turunkan Resolusi/FPS atau durasi video.';
    }
    send({ type: 'error', error: err.message, code: err.code || null, hint });
  } finally {
    cleanup();
    res.end();
  }
});

// ─── AM XML Parse ─────────────────────────────────────────────────
app.post('/api/amxml/parse', uploadAny.any(), async (req, res) => {
  const files = req.files || [];
  const cleanup = () => cleanupFiles(files);
  try {
    const body = req.body || {};
    let xmlText = typeof body.xml === 'string' ? body.xml : '';

    if (!xmlText) {
      const xmlFile =
        files.find((f) => f.fieldname === 'xml' || f.fieldname === 'xmlFile') ||
        files.find((f) => XML_EXTS.has(path.extname(f.originalname || '').toLowerCase())) ||
        files[0];
      if (xmlFile) {
        xmlText = fs.readFileSync(xmlFile.path, 'utf8');
      }
    }

    if (!xmlText || !String(xmlText).trim()) {
      cleanup();
      return res.status(400).json({ error: 'File XML atau konten XML wajib dikirim (field "xml" / "xmlFile").' });
    }

    const trimmed = String(xmlText).replace(/^\uFEFF/, '').trim();
    if (!/^<\?xml/i.test(trimmed) && !/^<scene[\s>]/i.test(trimmed) && !/^<am-scene[\s>]/i.test(trimmed)) {
      cleanup();
      return res.status(400).json({
        error: 'Konten bukan XML Alight Motion yang valid (harus diawali <?xml atau <scene>).',
        preview: trimmed.slice(0, 200),
      });
    }

    const parsed = parseAmXmlString(trimmed, (files[0] && files[0].originalname) || 'upload.xml');
    cleanup();
    res.json({ ok: true, mode: 'xml', ...parsed });
  } catch (err) {
    cleanup();
    res.status(400).json({ error: err.message || 'Gagal memparse XML' });
  }
});

// ─── AM XML Fetch ─────────────────────────────────────────────────
app.post('/api/amxml/fetch', async (req, res) => {
  const body = req.body || {};
  const url = body.url ? String(body.url).trim() : '';
  const xmlInline = typeof body.xml === 'string' ? body.xml : '';

  if (xmlInline && (/^<\?xml/i.test(xmlInline.trim()) || /^<scene[\s>]/i.test(xmlInline.trim()))) {
    try {
      const parsed = parseAmXmlString(xmlInline, 'inline.xml');
      return res.json({ ok: true, mode: 'xml', ...parsed, logs: [] });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'URL http/https wajib diisi (atau kirim XML langsung di field "xml")' });
  }

  const logs = [];
  try {
    const result = await resolveAmXmlOrTemplate(url, (m) => {
      logs.push(m);
      log('amxml/fetch', m);
    });

    if (result.mode === 'template') {
      return res.json({
        ok: true,
        mode: 'template',
        templateId: result.templateId,
        details: result.details,
        logs,
      });
    }

    return res.json({
      ok: true,
      mode: 'xml',
      ...result.parsed,
      logs,
    });
  } catch (err) {
    log('amxml/fetch', `Error: ${err.message}`);
    return res.status(err.status || 422).json({
      error: err.message || 'Gagal mengambil XML',
      code: err.code || null,
      hint: err.hint || null,
      preview: err.preview || null,
      logs,
    });
  }
});

// ─── AM XML Export to MP4 ─────────────────────────────────────────
app.post('/api/amxml/export', uploadAny.any(), async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };
  const files = req.files || [];
  const cleanup = () => cleanupFiles(files);

  try {
    const body = req.body || {};
    let xmlText = typeof body.xml === 'string' ? body.xml : '';
    if (!xmlText) {
      const xmlFile =
        files.find((f) => f.fieldname === 'xmlFile' || f.fieldname === 'xml' || XML_EXTS.has(path.extname(f.originalname || '').toLowerCase()));
      if (xmlFile) xmlText = fs.readFileSync(xmlFile.path, 'utf8');
    }
    if (!xmlText || !String(xmlText).trim()) {
      throw new Error('Konten XML wajib dikirim (field "xml" atau file xmlFile).');
    }

    send({ type: 'log', msg: 'Memparse XML Alight Motion…' });
    const parsed = parseAmXmlString(xmlText, body.sourceName || 'export.xml');

    const extOf = (f) => path.extname(f.originalname || '').toLowerCase();
    const mediaFiles = files.filter((f) =>
      IMAGE_EXTS.has(extOf(f)) || VIDEO_EXTS.has(extOf(f)) ||
      f.fieldname === 'photos' || /^photo_/i.test(f.fieldname || '')
    );
    const audioFile = files.find((f) =>
      f.fieldname === 'audio' || AUDIO_EXTS.has(extOf(f)) || (f.mimetype || '').startsWith('audio/')
    );

    const nonAudio = (parsed.media || []).filter((m) => m.category !== 'audio');
    if (!nonAudio.length) {
      throw new Error('XML tidak memiliki <media> gambar/video. Pastikan XML berasal dari project Alight Motion yang berisi foto.');
    }

    const photoMap = new Map();
    for (const f of mediaFiles) {
      const m = /^photo_(\d+)$/i.exec(f.fieldname || '');
      if (m) photoMap.set(Number(m[1]), f);
    }

    if (body.photoIndices) {
      try {
        const indices = JSON.parse(body.photoIndices);
        if (Array.isArray(indices)) {
          const genericFiles = files.filter((f) => f.fieldname === 'photos');
          indices.forEach((idx, i) => {
            if (!photoMap.has(Number(idx)) && genericFiles[i]) photoMap.set(Number(idx), genericFiles[i]);
          });
        }
      } catch {}
    }

    if (photoMap.size === 0) {
      nonAudio.forEach((m, i) => {
        const f = mediaFiles[i];
        if (f) photoMap.set(m.index, f);
      });
    } else {
      const used = new Set([...photoMap.values()].map((f) => f.path));
      const remaining = mediaFiles.filter((f) => !used.has(f.path));
      let ri = 0;
      for (const m of nonAudio) {
        if (!photoMap.has(m.index) && remaining[ri]) {
          photoMap.set(m.index, remaining[ri++]);
        }
      }
      const existing = [...photoMap.values()];
      for (const m of nonAudio) {
        if (!photoMap.has(m.index) && existing.length) {
          photoMap.set(m.index, existing[existing.length - 1]);
        }
      }
    }

    if (photoMap.size === 0) {
      throw new Error('Minimal 1 foto harus diunggah untuk slot media pada XML.');
    }

    const audioVolume = Number(body.audioVolume);
    const result = await renderAmXmlToVideo({
      parsed,
      photoMap,
      audioFile,
      audioVolume: Number.isFinite(audioVolume) ? audioVolume : 1,
      res: parseInt(body.res, 10) || 0,
      fps: parseInt(body.fps, 10) || 0,
      onLog: (msg) => send({ type: 'log', msg }),
    });

    const videoBuf = fs.readFileSync(result.outPath);
    safeUnlink(result.outPath);

    send({
      type: 'done',
      result: {
        width: result.width,
        height: result.height,
        fps: result.fps,
        durationSec: result.durationSec,
        bytes: result.bytes,
        fileName: `irgimods-xml-${Date.now()}.mp4`,
      },
      video: videoBuf.toString('base64'),
    });
  } catch (err) {
    log('amxml/export', `Error: ${err.message}`);
    send({ type: 'error', error: err.message, code: err.code || null, hint: err.hint || null });
  } finally {
    cleanup();
    res.end();
  }
});

// ─── Google Drive Proxy ───────────────────────────────────────────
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
      const m = html.match(/https:\/\/drive\.(?:google\.com|usercontent\.google\.com)\/[^\s"'<>]+(?:confirm=[^&"'\s]+)[^\s"'<>]*/i);
      if (m) {
        const r2 = await fetchWithRetry(m[0].replace(/&amp;/g, '&'), {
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

// ─── Multer / error handler ───────────────────────────────────────
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const map = {
      LIMIT_FILE_SIZE: {
        status: 413,
        message: IS_VERCEL
          ? `File terlalu besar. Di Vercel batas maksimal ${MAX_BODY_MB} MB. Gunakan Google Drive atau kompres foto.`
          : `File terlalu besar (maks ${MAX_BODY_MB} MB).`,
      },
      LIMIT_FILE_COUNT: { status: 400, message: `Jumlah file melebihi batas (maks ${IS_VERCEL ? 18 : 40})` },
      LIMIT_UNEXPECTED_FILE: { status: 400, message: `Field "${err.field}" tidak dikenali` },
    };
    const m = map[err.code] || { status: 400, message: `Upload error: ${err.message}` };
    return res.status(m.status).json({ error: m.message });
  }
  if (err && /Format tidak didukung/i.test(err.message)) return res.status(400).json({ error: err.message });
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: `Body terlalu besar (maks ${MAX_BODY_MB} MB). Gunakan Google Drive untuk file besar.` });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: `JSON tidak valid: ${err.message}` });
  }
  log('error', err.message);
  res.status(err.status || 500).json({ error: err.message || 'Server error', code: err.code || null, hint: err.hint || null });
});

// ─── 404 fallback ─────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: `Endpoint tidak ditemukan: ${req.method} ${req.originalUrl}`,
    hint: 'Endpoint tersedia: /api/health, /api/diagnose, /api/search, /api/info?input=... (atau /api/info/*), /api/create, /api/export, /api/amxml/parse, /api/amxml/fetch, /api/amxml/export, /api/gdrive/download',
  });
});

// ─── Start (lokal) ────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n═══════════════════════════════════════════════════════`);
    console.log(`  irgxymods v6.4 — http://localhost:${PORT}`);
    console.log(`═══════════════════════════════════════════════════════`);
    console.log(`  Node     : ${process.version}`);
    console.log(`  Vercel   : ${IS_VERCEL ? 'ya' : 'tidak'}`);
    console.log(`  Uploads  : ${UPLOAD_DIR}`);
    console.log(`  Outputs  : ${OUTPUT_DIR}`);
    console.log(`  FFmpeg   : ${FFMPEG_PATH}`);
    console.log(`  Max body : ${MAX_BODY_MB} MB`);
    console.log(`═══════════════════════════════════════════════════════\n`);
  });
  process.on('SIGTERM', () => {
    log('shutdown', 'Menerima SIGTERM, keluar bersih…');
    process.exit(0);
  });
}

module.exports = app;