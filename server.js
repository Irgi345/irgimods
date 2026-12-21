#!/usr/bin/env node
'use strict';

if (typeof fetch !== 'function') {
  console.error('❌ Node.js ini tidak punya fetch() global. Wajib Node >= 18 (disarankan >= 22).');
  process.exit(1);
}

const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseAmXmlFile, parseAmXmlString } = require('./amxml');

const BASE_URL = 'https://templateviral.web.id';
const ROOT_DIR = __dirname;
const SESSION_PATH = path.resolve(ROOT_DIR, '.session.json');
const UPLOAD_DIR = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.resolve(ROOT_DIR, 'uploads');
const OUTPUT_DIR = process.env.OUTPUT_DIR ? path.resolve(process.env.OUTPUT_DIR) : path.resolve(ROOT_DIR, 'outputs');
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const PORT = Number(process.env.PORT) || 3000;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// ═══════════════════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════════════════
function baseHeaders(extra = {}) {
  return {
    'user-agent': USER_AGENT,
    'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    ...extra,
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function loadSession() {
  try {
    if (!fs.existsSync(SESSION_PATH)) return { myTemplates: [], hiddenMine: [], seed: Math.floor(Math.random() * 2e9) };
    const data = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    return {
      myTemplates: Array.isArray(data.myTemplates) ? data.myTemplates : [],
      hiddenMine: Array.isArray(data.hiddenMine) ? data.hiddenMine : [],
      seed: Number.isFinite(data.seed) ? data.seed : Math.floor(Math.random() * 2e9),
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
  const tmp = `${SESSION_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, SESSION_PATH);
  return clean;
}

function upsertMyTemplate(session, entry) {
  if (!entry || !entry.id) return session;
  const list = [entry, ...session.myTemplates.filter((item) => item.id !== entry.id)];
  session.myTemplates = list.slice(0, 60);
  return saveSession(session);
}

function getMineIds(session) {
  const ids = [];
  for (const item of session.myTemplates || []) {
    if (Array.isArray(item.projects) && item.projects.length) {
      for (const proj of item.projects) if (proj && proj.id) ids.push(String(proj.id));
    } else if (item.template) ids.push(String(item.template));
    else if (item.id && /^\d+$/.test(String(item.id))) ids.push(String(item.id));
  }
  return [...new Set(ids)];
}

async function fetchWithRetry(url, options = {}, { retries = 3, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const parentSignal = options.signal;
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) { clearTimeout(timer); throw new DOMException('Aborted', 'AbortError'); }
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    try {
      const res = await fetch(url, { ...options, signal: controller.signal, headers: baseHeaders(options.headers || {}) });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(30000, retryAfter * 1000)
          : Math.min(15000, 800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
        await res.arrayBuffer().catch(() => {});
        await sleep(delayMs);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (parentSignal?.aborted) throw err;
      if (attempt < retries) {
        await sleep(Math.min(10000, 700 * Math.pow(2, attempt)) + Math.floor(Math.random() * 300));
        continue;
      }
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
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
    const message = data?.error || data?.message || `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return { res, data };
}

function parseTemplateId(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Template ID atau URL wajib diisi.');
  if (/^[a-zA-Z0-9_-]+$/.test(raw) && !raw.includes('://')) return raw;
  const match = raw.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  try {
    const u = new URL(raw);
    const m = u.pathname.match(/\/(?:id\/)?t\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
  } catch {}
  throw new Error(`Format ID atau URL template tidak valid: ${raw}`);
}

function extractGoogleDriveFileId(url) {
  const patterns = [
    /https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/,
    /https:\/\/drive\.google\.com\/open\?id=([a-zA-Z0-9_-]+)/,
    /https:\/\/drive\.google\.com\/uc\?id=([a-zA-Z0-9_-]+)/,
    /https:\/\/drive\.google\.com\/uc\?export=download&id=([a-zA-Z0-9_-]+)/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

function formatDuration(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '-';
  const r = Math.round(s);
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function extractAspect(w, h) {
  if (!w || !h) return null;
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(w), Math.round(h));
  return `${Math.round(w) / d}:${Math.round(h) / d}`;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
    '.avif': 'image/avif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  };
  return map[ext] || 'application/octet-stream';
}

function parsePngSize(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function parseGifSize(buf) {
  if (buf.length < 10) return null;
  const sig = buf.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function parseJpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) { offset += 1; continue; }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
    if (offset + 3 >= buf.length) break;
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    const isSof = [0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker);
    if (isSof && offset + 8 < buf.length) return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    offset += 2 + segLen;
  }
  return null;
}

function parseWebpSize(buf) {
  if (buf.length < 30) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') return null;
  if (buf.subarray(8, 12).toString('ascii') !== 'WEBP') return null;
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X' && buf.length >= 30) {
    return {
      width: 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16),
      height: 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16),
    };
  }
  if (chunk === 'VP8 ' && buf.length >= 30) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
    return {
      width: 1 + (((b1 & 0x3f) << 8) | b0),
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
    };
  }
  return null;
}

function parseBmpSize(buf) {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) };
}

function readImageDimensions(buf, fallback = { width: 1080, height: 1080 }) {
  return parseJpegSize(buf) || parsePngSize(buf) || parseWebpSize(buf) || parseGifSize(buf) || parseBmpSize(buf) || fallback;
}

function computeBitrate(outW, outH, outFps) {
  const areaFactor = Math.pow((outW * outH) / (1080 * 1080), 0.72);
  const fpsFactor = Math.pow(Math.max(24, outFps) / 30, 0.6);
  return Math.round(Math.max(2_000_000, Math.min(18_000_000, 5_300_000 * areaFactor * fpsFactor)));
}

function findDirectUrlsInObject(obj) {
  const found = new Set();
  const urlRe = /https?:\/\/[^\s"'<>\\]+/gi;
  const interesting = /(capcut\.(com|net)|alight\.(page\.)?link|alightcreative\.com|tiktok\.com|youtu\.be|youtube\.com|\.xml(?:$|\?))/i;
  const walk = (val) => {
    if (!val) return;
    if (typeof val === 'string') {
      const matches = val.match(urlRe);
      if (matches) for (const u of matches) if (interesting.test(u)) found.add(u);
      return;
    }
    if (Array.isArray(val)) { for (const item of val) walk(item); return; }
    if (typeof val === 'object') { for (const v of Object.values(val)) walk(v); }
  };
  walk(obj);
  return [...found];
}

function normalizeCreateUrl(input) {
  const cleaned = String(input || '').trim();
  if (!cleaned) return null;

  if (/^\d{15,25}$/.test(cleaned)) {
    return { url: `https://www.capcut.com/template-detail/${cleaned}`, kind: 'template', app: 'capcut' };
  }

  const normalized = cleaned
    .replace(/\s*[([\{<]\s*(?:dot|titik|ttk)\s*[)\]\}>]\s*/gi, '.')
    .replace(/([a-z0-9])\s+(?:dot|titik|ttk)\s+(?=[a-z0-9])/gi, '$1.');

  const urlMatch = normalized.match(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s"'<>]*/i);
  const candidate = (urlMatch ? urlMatch[0] : normalized).replace(/[.,;!?'")\]}>…]+$/, '');

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
  } catch {
    return null;
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = u.pathname || '/';

  if (/(^|\.)capcut\.(com|net)$/.test(host)) {
    const cleanedPathname = pathname.replace(/^\/[a-z]{2}(-[a-z]{2})?\//, '/');
    const idMatch = /(?:template-detail|templates?)\/(?:[^/]*\/)?(\d{15,25})/.exec(cleanedPathname);
    const id = (idMatch && idMatch[1]) ||
      ['templateId', 'template_id', 'create_id'].map((k) => u.searchParams.get(k)).find((v) => /^\d{15,25}$/.test(v || ''));
    if (id) return { url: `https://www.capcut.com/template-detail/${id}`, kind: 'template', app: 'capcut' };
    return cleanedPathname.length > 2
      ? { url: `https://${u.hostname.toLowerCase()}${cleanedPathname}`, kind: 'template', app: 'capcut' }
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

  if (
    host === 'vt.tiktok.com' || host === 'vm.tiktok.com' ||
    host === 'vt.tt.site' || host === 'vm.tt.site' ||
    ((host === 'tiktok.com' || host === 'tt.site') && /^\/t\/[A-Za-z0-9_-]+/i.test(pathname)) ||
    (host === 'tt.site' && /^\/[A-Za-z0-9_-]{4,}/i.test(pathname))
  ) {
    return { url: u.href, kind: 'social', platform: 'tiktok' };
  }

  if (host === 'tiktok.com' || host === 'm.tiktok.com') {
    const m = /\/(?:@([^/]+)\/)?(?:video|photo|v)\/(\d{15,25})/i.exec(pathname);
    if (m) {
      return {
        url: m[1] ? `https://www.tiktok.com/@${m[1].replace(/^@/, '')}/video/${m[2]}` : `https://www.tiktok.com/video/${m[2]}`,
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

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return { url: `https://www.youtube.com/watch?v=${v}`, kind: 'social', platform: 'youtube' };
    const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(pathname);
    if (m) return { url: `https://www.youtube.com/watch?v=${m[1]}`, kind: 'social', platform: 'youtube' };
  }

  return null;
}

function mapTemplateItem(item) {
  const isProject = Array.isArray(item.projects) && item.projects.length > 1;
  const directPresetUrl = item.directPresetUrl || item.source_url || item.preset_url || item.original_url || null;
  const coverQuery = item.preview_v ? `?v=${encodeURIComponent(item.preview_v)}` : '';
  const previewParams = new URLSearchParams();
  if (item.preview_v) previewParams.set('v', item.preview_v);
  const previewQs = previewParams.toString();
  return {
    id: String(item.id),
    title: item.title || '',
    app: item.app || null,
    tier: item.tier || 'free',
    url: `${BASE_URL}/id/t/${encodeURIComponent(item.id)}`,
    type: isProject ? 'project' : 'foto',
    slots: Number.isFinite(item.slots) ? item.slots : null,
    projectCount: isProject ? item.projects.length : null,
    projects: isProject ? item.projects.map((p) => ({
      id: String(p.id), title: p.title || '', ratio: p.ratio || null,
      url: `${BASE_URL}/id/t/${encodeURIComponent(p.id)}`,
    })) : null,
    ratio: item.ratio || extractAspect(item.width, item.height),
    width: item.width || null,
    height: item.height || null,
    duration_s: item.duration_s ?? null,
    thumbnailUrl: `${BASE_URL}/api/t/${encodeURIComponent(item.id)}/cover.webp${coverQuery}`,
    previewUrl: item.preview ? `${BASE_URL}/api/t/${encodeURIComponent(item.id)}/preview.mp4${previewQs ? `?${previewQs}` : ''}` : null,
    directPresetUrl,
  };
}

async function searchTemplates({ q = '', tab = 'semua', page = 1, limit = 20, app = null }) {
  const session = loadSession();
  const query = String(q || '').trim();
  const tabKind = tab === 'saya' || tab === 'mine' ? 'mine' : 'all';
  const params = new URLSearchParams({ kind: tabKind });
  if (app === 'alight-motion' || app === 'capcut') params.set('app', app);

  const mineIds = getMineIds(session);
  if (mineIds.length) params.set('mine', mineIds.join(','));
  if (session.hiddenMine?.length) params.set('hide', session.hiddenMine.join(','));

  if (tabKind === 'mine' && !mineIds.length) {
    return {
      query, tab, page, limit, total: 0,
      counts: { all: 0, ai: 0, mine: 0 },
      next: null, items: [], sessionPath: SESSION_PATH,
    };
  }

  let rawItems = [];
  let counts = { all: 0, ai: 0, mine: mineIds.length };
  let next = null;

  if (tabKind === 'all' && !query) {
    const offset = (page - 1) * limit;
    params.set('seed', String(session.seed));
    params.set('limit', String(limit));
    if (offset > 0) params.set('offset', String(offset));
    const { data } = await fetchJson(`${BASE_URL}/api/templates?${params.toString()}`, { headers: { referer: `${BASE_URL}/id` } });
    rawItems = Array.isArray(data.items) ? data.items : [];
    counts = data.counts || counts;
    next = data.next ?? null;
  } else {
    const wantTotal = page * limit;
    if (query) params.set('q', query);
    params.set('limit', String(Math.min(60, wantTotal)));
    const { data } = await fetchJson(`${BASE_URL}/api/templates?${params.toString()}`, { headers: { referer: `${BASE_URL}/id` } });
    const allItems = Array.isArray(data.items) ? data.items : [];
    const start = (page - 1) * limit;
    rawItems = allItems.slice(start, start + limit);
    counts = data.counts || counts;
    next = data.next ?? (allItems.length > start + limit ? String(start + limit) : null);
  }

  const items = rawItems.map(mapTemplateItem);
  return {
    query, tab: tabKind === 'mine' ? 'saya' : 'semua',
    page, limit,
    total: tabKind === 'mine' ? counts.mine : counts.all,
    counts, next,
    directPresetExposed: items.some((it) => Boolean(it.directPresetUrl)),
    items,
  };
}

async function fetchTemplateDetails(id) {
  const [{ data: meta }, jobRes] = await Promise.all([
    fetchJson(`${BASE_URL}/api/t/${encodeURIComponent(id)}`, { headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(id)}` } }),
    fetchJson(`${BASE_URL}/api/t/${encodeURIComponent(id)}/job`, { headers: { referer: `${BASE_URL}/id/t/${encodeURIComponent(id)}` } }).catch((err) => ({ data: null, error: err })),
  ]);

  const job = jobRes.data;
  const engine = job?.engine === 'am' ? 'am' : meta.app === 'alight-motion' ? 'am' : 'capcut';
  const rawSlots = Array.isArray(job?.slots) ? job.slots : [];
  const slots = rawSlots.map((s, idx) => ({
    index: idx + 1,
    key: s.key || null,
    amKey: s.am_key || null,
    type: s.type || 'photo',
    width: s.width || null,
    height: s.height || null,
    ratio: extractAspect(s.width, s.height),
    startUs: s.start_us ?? 0,
    startSec: Number(((s.start_us ?? 0) / 1e6).toFixed(3)),
    own: Boolean(s.own),
    isDefault: Boolean(s.default),
    materials: Array.isArray(s.materials) ? s.materials : [],
  }));

  const directLinks = [
    ...new Set([
      ...findDirectUrlsInObject(meta),
      ...(job ? findDirectUrlsInObject(job.meta || {}) : []),
    ]),
  ];
  const directPresetUrl = meta.directPresetUrl || meta.source_url || meta.preset_url || meta.original_url || directLinks[0] || null;
  const previewParams = meta.preview_v ? `?v=${encodeURIComponent(meta.preview_v)}` : '';

  return {
    id: String(meta.id),
    title: meta.title || '',
    app: meta.app || null,
    engine,
    tier: meta.tier || 'free',
    needsLogin: meta.tier === 'pro',
    ratio: meta.ratio || extractAspect(meta.width, meta.height),
    width: job?.scene?.width || job?.meta?.width || meta.width || null,
    height: job?.scene?.height || job?.meta?.height || meta.height || null,
    fps: job?.scene?.fps || job?.meta?.fps || job?.draft?.fps || null,
    duration_s: meta.duration_s ?? job?.meta?.duration_s ?? null,
    slotCount: slots.length || meta.slots || 0,
    slots,
    textsCount: Array.isArray(job?.texts) ? job.texts.length : 0,
    author: meta.author || null,
    tiktokUsername: meta.tiktokUsername || job?.tiktokUsername || null,
    songs: Array.isArray(meta.songs) ? meta.songs : [],
    related: Array.isArray(meta.related) ? meta.related : [],
    url: `${BASE_URL}/id/t/${encodeURIComponent(meta.id)}`,
    thumbnailUrl: `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/cover.webp${previewParams}`,
    previewUrl: meta.preview ? `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/preview.mp4${previewParams}` : null,
    directPresetUrl,
    sourceLinks: directLinks,
    jobError: jobRes.error ? jobRes.error.message : null,
  };
}

async function createFromUrl(rawUrl, flags, onLog) {
  const log = (msg) => onLog?.(msg);
  const parsed = normalizeCreateUrl(rawUrl);
  if (!parsed) {
    throw new Error('Link tidak valid. Format didukung: CapCut (capcut.com/template-detail/...), Alight Motion (alight.link/... atau alightcreative.com/share/...), TikTok, YouTube.');
  }

  const session = loadSession();
  let targetLink = parsed.url;
  let sourcePost = null;
  let resolvedPresets = [];

  if (parsed.kind === 'social') {
    const key = crypto.randomUUID().replace(/-/g, '');
    log(`[create] Memindai link ${parsed.platform}: ${parsed.url}`);
    let data;
    try {
      const res = await fetchJson(
        `${BASE_URL}/api/resolve-link`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
          body: JSON.stringify({ url: parsed.url, key }),
        },
        { retries: 1, timeoutMs: Math.min(flags.timeout * 1000, 90000) }
      );
      data = res.data;
    } catch (err) {
      if (err.status === 404) {
        throw new Error(`Link ${parsed.platform} tidak dapat di-resolve (HTTP 404). Kemungkinan: postingan tidak mengandung template, URL salah, atau konten sudah dihapus. URL: ${parsed.url}`);
      }
      throw new Error(`Resolve ${parsed.platform} gagal (HTTP ${err.status || 'network'}): ${err.message}`);
    }

    resolvedPresets = Array.isArray(data.presets) ? data.presets : [];
    if (!resolvedPresets.length) {
      return {
        status: 'no_preset_found', sourceUrl: parsed.url, post: data.post || null, presets: [],
        message: 'Tidak ada link template/preset langsung yang ditemukan pada postingan ini.',
      };
    }

    const pickIdx = Math.min(Math.max(0, flags.pick - 1), resolvedPresets.length - 1);
    const chosen = resolvedPresets[pickIdx];
    if (chosen.awaiting_review) {
      return {
        status: 'awaiting_review', sourceUrl: parsed.url, preset: chosen,
        directPresetUrl: chosen.link || null,
        message: 'Preset ditemukan tetapi sedang menunggu review admin.',
      };
    }

    targetLink = chosen.link;
    const post = data.post || {};
    if (post.url) {
      sourcePost = { url: post.url, platform: post.platform, author: post.author, title: post.title, found_in: chosen.found_in };
    }
    log(`[create] Preset ditemukan (${resolvedPresets.length}): ${targetLink}`);
  } else {
    log(`[create] Mengirim link template (${parsed.app}): ${targetLink}`);
  }

  const payload = sourcePost ? { url: targetLink, source_post: sourcePost } : { url: targetLink };
  let queued;
  try {
    const res = await fetchJson(
      `${BASE_URL}/api/imports`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE_URL, referer: `${BASE_URL}/id` },
        body: JSON.stringify(payload),
      },
      { retries: 1, timeoutMs: 45000 }
    );
    queued = res.data;
  } catch (err) {
    if (err.status === 404) {
      throw new Error(`Template tidak ditemukan di templateviral.web.id (HTTP 404). Kemungkinan: link template salah, sudah dihapus, atau belum pernah di-import sebelumnya. URL: ${targetLink}`);
    }
    if (err.status === 400) {
      throw new Error(`Link ditolak server import (HTTP 400): ${err.message}. URL: ${targetLink}`);
    }
    throw new Error(`Gagal mengirim link ke server import (HTTP ${err.status || 'network'}): ${err.message}`);
  }

  let finalState = queued;

  if (queued.status === 'exists') {
    const firstMeta = Array.isArray(queued.templates) && queued.templates[0] ? queued.templates[0] : null;
    const firstId = queued.template || firstMeta?.id;
    if (!firstId) throw new Error('Server melaporkan template sudah ada, tetapi ID tidak bisa ditentukan.');
    const details = await fetchTemplateDetails(firstId).catch(() => null);
    return {
      status: 'exists', id: String(firstId),
      url: `${BASE_URL}/id/t/${encodeURIComponent(firstId)}`,
      title: details?.title || queued.title || firstMeta?.title || null,
      ratio: details?.ratio || firstMeta?.ratio || null,
      slots: details?.slotCount ?? firstMeta?.slots ?? null,
      duration_s: details?.duration_s ?? firstMeta?.duration_s ?? null,
      publiclyAvailable: Boolean(details),
      directPresetUrl: targetLink,
      templates: queued.templates || null,
      missingFonts: queued.missing_fonts || [],
      resolvedPresets,
    };
  }

  if (queued.id) {
    upsertMyTemplate(session, {
      id: queued.id, app: queued.app || parsed.app || null,
      status: queued.status, position: queued.position ?? null, title: queued.title || null,
    });
  }

  const deadline = Date.now() + flags.timeout * 1000;
  while (queued.id && ['queued', 'building'].includes(finalState.status) && Date.now() < deadline) {
    log(`[create] Status: ${finalState.status}${finalState.position ? ` (antrian #${finalState.position})` : ''}${finalState.step ? ` - ${finalState.step}` : ''}`);
    await sleep(2500);
    let polled;
    try {
      const res = await fetchJson(
        `${BASE_URL}/api/imports/${encodeURIComponent(queued.id)}`,
        { headers: { referer: `${BASE_URL}/id` } },
        { retries: 2, timeoutMs: 15000 }
      );
      polled = res.data;
    } catch (err) {
      if (err.status === 404) {
        session.myTemplates = session.myTemplates.filter((item) => item.id !== queued.id);
        saveSession(session);
        throw new Error(err.message || 'Import tidak ditemukan atau sudah kedaluwarsa di server (404).');
      }
      throw err;
    }
    finalState = polled;
    upsertMyTemplate(session, {
      id: queued.id, app: finalState.app || queued.app || parsed.app || null,
      status: finalState.status, position: finalState.position ?? null,
      title: finalState.title || queued.title || null,
      template: finalState.template || null,
      projects: finalState.templates || null,
      missing_fonts: finalState.missing_fonts || [],
    });
    if (finalState.status === 'error') throw new Error(finalState.error || 'Gagal membuat template dari link.');
  }

  if (['queued', 'building'].includes(finalState.status)) {
    throw new Error(`Timeout setelah ${flags.timeout}s menunggu import ${queued.id} (status: ${finalState.status}).`);
  }

  const firstFinalMeta = Array.isArray(finalState.templates) && finalState.templates[0] ? finalState.templates[0] : null;
  const createdId = finalState.template || firstFinalMeta?.id;
  const details = createdId ? await fetchTemplateDetails(createdId).catch(() => null) : null;

  return {
    status: finalState.status,
    importId: queued.id || null,
    id: createdId ? String(createdId) : null,
    url: createdId ? `${BASE_URL}/id/t/${encodeURIComponent(createdId)}` : null,
    title: details?.title || finalState.title || firstFinalMeta?.title || null,
    ratio: details?.ratio || firstFinalMeta?.ratio || null,
    slots: details?.slotCount ?? firstFinalMeta?.slots ?? null,
    duration_s: details?.duration_s ?? firstFinalMeta?.duration_s ?? null,
    publiclyAvailable: Boolean(details),
    directPresetUrl: targetLink,
    templates: finalState.templates || null,
    missingFonts: finalState.missing_fonts || [],
    resolvedPresets,
  };
}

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
  const bitrate = computeBitrate(outW, outH, outFps);
  return { width: outW, height: outH, fps: outFps, bitrate, audioBitrate: 192_000 };
}

async function uploadBlobChunked(sha, buf, referer, onProgress) {
  let state = null;
  try {
    const check = await fetchJson(`${BASE_URL}/api/render/blobs/${sha}/part`, { headers: { referer } }, { retries: 1, timeoutMs: 15000 });
    state = check.data;
  } catch { state = null; }

  if (state?.done) { onProgress?.(buf.length); return; }

  if (!state) {
    const res = await fetchWithRetry(
      `${BASE_URL}/api/render/blobs/${sha}`,
      { method: 'PUT', headers: { 'content-type': 'application/octet-stream', origin: BASE_URL, referer }, body: buf },
      { retries: 2, timeoutMs: 60000 }
    );
    if (!res.ok) throw new Error(`Upload blob gagal: HTTP ${res.status}`);
    onProgress?.(buf.length);
    return;
  }

  let have = Number(state.have) || 0;
  while (have < buf.length) {
    const end = Math.min(buf.length, have + DEFAULT_CHUNK_BYTES);
    const chunk = buf.subarray(have, end);
    const { data } = await fetchJson(
      `${BASE_URL}/api/render/blobs/${sha}?offset=${have}&total=${buf.length}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', origin: BASE_URL, referer },
        body: chunk,
      },
      { retries: 3, timeoutMs: 60000 }
    );
    if (data.done) break;
    have = Number(data.have) || end;
    onProgress?.(have);
  }
  onProgress?.(buf.length);
}

async function waitForCloudJob(jobId, referer, timeoutMs, onLog) {
  const deadline = Date.now() + timeoutMs;
  let lastPct = -1;
  let lastState = '';

  const pollOnce = async () => {
    const { data } = await fetchJson(
      `${BASE_URL}/api/render/jobs/${encodeURIComponent(jobId)}`,
      { headers: { referer } },
      { retries: 1, timeoutMs: 15000 }
    );
    return data;
  };

  while (Date.now() < deadline) {
    const controller = new AbortController();
    const remain = Math.max(5000, deadline - Date.now());
    const timer = setTimeout(() => controller.abort(), Math.min(remain, 120000));
    try {
      const res = await fetch(`${BASE_URL}/api/render/jobs/${encodeURIComponent(jobId)}/events`, {
        headers: baseHeaders({ accept: 'text/event-stream', referer }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines = [];

      const flushEvent = () => {
        if (!dataLines.length) { eventName = 'message'; return null; }
        const raw = dataLines.join('\n');
        dataLines = [];
        const ev = eventName;
        eventName = 'message';
        let parsed = {};
        try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
        if (ev === 'state') {
          const st = `${parsed.state || ''}${parsed.position ? ` #${parsed.position}` : ''}`;
          if (st && st !== lastState) { lastState = st; onLog?.(`[export/cloud] Status render: ${st}`); }
        } else if (ev === 'progress') {
          const pct = Math.round((Number(parsed.progress) || 0) * 100);
          if (pct >= lastPct + 10 || pct === 100) { lastPct = pct; onLog?.(`[export/cloud] Progress render: ${pct}%`); }
        } else if (ev === 'done') {
          return { done: true, data: parsed };
        } else if (ev === 'failed') {
          const err = new Error(parsed.error || 'Cloud render gagal.');
          if (parsed.unavailable) err.cloudUnavailable = true;
          throw err;
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (line === '') {
            const out = flushEvent();
            if (out?.done) return out.data;
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
      }
      const tail = flushEvent();
      if (tail?.done) return tail.data;
    } catch (err) {
      if (err.cloudUnavailable || /Cloud render gagal/i.test(err.message)) throw err;
    } finally {
      clearTimeout(timer);
    }

    const st = await pollOnce().catch(() => null);
    if (st?.state === 'done') return st;
    if (st?.state === 'failed') {
      const err = new Error(st.error || 'Cloud render gagal.');
      if (st.unavailable) err.cloudUnavailable = true;
      throw err;
    }
    await sleep(2000);
  }
  throw new Error(`Timeout menunggu hasil cloud render (${jobId}).`);
}

async function exportViaCloud(details, photoFiles, outPath, flags, onLog) {
  const referer = details.url;
  onLog?.('[export] Mengecek status cloud render...');
  const { data: status } = await fetchJson(`${BASE_URL}/api/render/status`, { headers: { referer } }, { retries: 1, timeoutMs: 10000 });
  if (!status?.userExport) {
    const err = new Error('Cloud render sedang tidak aktif untuk guest.');
    err.cloudUnavailable = true;
    throw err;
  }

  const slotEntries = details.slots.map((slot, idx) => {
    const filePath = photoFiles[idx];
    const buf = fs.readFileSync(filePath);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const dims = readImageDimensions(buf, { width: slot.width || details.width || 1080, height: slot.height || details.height || 1080 });
    return {
      key: slot.key, filePath, name: path.basename(filePath), type: getMimeType(filePath), buf, sha,
      info: { width: dims.width, height: dims.height, kind: 'photo' },
    };
  });

  onLog?.('[export/cloud] Mengecek blob SHA-256 di server...');
  const hashes = slotEntries.map((s) => s.sha);
  const { data: checkData } = await fetchJson(
    `${BASE_URL}/api/render/blobs/check`,
    { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE_URL, referer }, body: JSON.stringify({ hashes }) },
    { retries: 2, timeoutMs: 20000 }
  );
  const missingSet = new Set(Array.isArray(checkData.missing) ? checkData.missing : []);
  const toUpload = slotEntries.filter((s) => missingSet.has(s.sha));
  if (toUpload.length) {
    onLog?.(`[export/cloud] Mengupload ${toUpload.length} foto baru...`);
    const uploadedShas = new Set();
    for (const item of toUpload) {
      if (uploadedShas.has(item.sha)) continue;
      await uploadBlobChunked(item.sha, item.buf, referer);
      uploadedShas.add(item.sha);
      onLog?.(`[export/cloud] Upload selesai: ${item.name} (${formatBytes(item.buf.length)})`);
    }
  } else {
    onLog?.('[export/cloud] Semua foto sudah tersedia di cache server.');
  }

  const output = buildOutputConfig(details, flags);
  const slotsPayload = {};
  for (const s of slotEntries) {
    slotsPayload[s.key] = { sha: s.sha, kind: 'photo', info: s.info, crop: null, trimStartSec: 0, volume: 1, type: s.type, name: s.name };
  }

  onLog?.(`[export/cloud] Mengirim job render (${output.width}x${output.height} @ ${output.fps}fps)...`);
  let job;
  try {
    const res = await fetchJson(
      `${BASE_URL}/api/render/jobs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE_URL, referer },
        body: JSON.stringify({ templateId: details.id, mode: 'export', output, slots: slotsPayload, texts: {} }),
      },
      { retries: 1, timeoutMs: 30000 }
    );
    job = res.data;
  } catch (err) {
    if ([403, 429, 503].includes(err.status)) err.cloudUnavailable = true;
    throw err;
  }

  if (!job?.id) throw new Error('Server tidak mengembalikan job ID render.');
  onLog?.(`[export/cloud] Job dibuat: ${job.id}`);

  const finished = await waitForCloudJob(job.id, referer, flags.timeout * 1000, onLog);
  onLog?.('[export/cloud] Mengunduh hasil MP4...');

  const dl = await fetchWithRetry(
    `${BASE_URL}/api/render/jobs/${encodeURIComponent(job.id)}/result`,
    { headers: { referer } },
    { retries: 2, timeoutMs: Math.max(60000, flags.timeout * 1000) }
  );
  if (!dl.ok || !dl.body) throw new Error(`Gagal mengunduh MP4: HTTP ${dl.status}`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.part`;
  const ws = fs.createWriteStream(tmpOut);
  const reader = dl.body.getReader();
  let bytesWritten = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      ws.write(value);
      bytesWritten += value.length;
    }
    await new Promise((resolve, reject) => { ws.end(() => resolve()); ws.on('error', reject); });
    fs.renameSync(tmpOut, outPath);
  } catch (err) {
    ws.destroy();
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    throw err;
  }

  return {
    method: 'cloud-http', jobId: job.id, outPath, bytes: bytesWritten,
    width: finished.meta?.width || output.width,
    height: finished.meta?.height || output.height,
    fps: finished.meta?.fps || output.fps,
    videoCodec: finished.meta?.videoCodec || 'avc',
    audioCodec: finished.meta?.audioCodec || 'aac',
  };
}

function findChromiumBinary() {
  const candidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const bin of candidates) if (fs.existsSync(bin)) return bin;
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// JOB MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════
const jobs = new Map();

function createJob(type) {
  const id = crypto.randomUUID();
  const job = { id, type, status: 'pending', logs: [], listeners: new Set(), resultPath: null, error: null, meta: {}, createdAt: Date.now() };
  jobs.set(id, job);
  setTimeout(() => {
    jobs.delete(id);
    if (job.resultPath && fs.existsSync(job.resultPath)) { try { fs.unlinkSync(job.resultPath); } catch {} }
  }, 60 * 60 * 1000);
  return job;
}

function jobSend(job, payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const listener of job.listeners) { try { listener(data); } catch {} }
}

function jobLog(job, msg) {
  const entry = { type: 'log', msg, t: Date.now() };
  job.logs.push(entry);
  jobSend(job, entry);
}

function jobDone(job, result) {
  job.status = 'done';
  job.meta.result = result;
  jobSend(job, { type: 'done', result });
}

function jobFailed(job, error) {
  job.status = 'error';
  job.error = error;
  jobSend(job, { type: 'failed', error });
}

function attachSSE(req, res, job) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  for (const entry of job.logs) res.write(`data: ${JSON.stringify(entry)}\n\n`);

  if (job.status === 'done') {
    res.write(`data: ${JSON.stringify({ type: 'done', result: job.meta.result })}\n\n`);
    res.end();
    return;
  }
  if (job.status === 'error') {
    res.write(`data: ${JSON.stringify({ type: 'failed', error: job.error })}\n\n`);
    res.end();
    return;
  }

  const listener = (data) => {
    res.write(data);
    if (data.includes('"type":"done"') || data.includes('"type":"failed"')) {
      res.end();
      job.listeners.delete(listener);
    }
  };
  job.listeners.add(listener);
  req.on('close', () => job.listeners.delete(listener));
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPRESS APP
// ═══════════════════════════════════════════════════════════════════════════
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 50 * 1024 * 1024, files: 20 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (IMAGE_EXTS.has(ext)) cb(null, true);
    else cb(new Error(`Format tidak didukung: ${ext}. Gunakan JPG/PNG/WebP/GIF/BMP/AVIF.`));
  },
});

// ─── Health & Diagnose ────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    ok: true, service: 'irgxymods', version: '3.0.0', node: process.version,
    time: new Date().toISOString(),
    paths: { uploads: UPLOAD_DIR, outputs: OUTPUT_DIR, session: SESSION_PATH },
  });
});

app.get('/api/diagnose', async (req, res) => {
  const checks = [];
  try {
    const t0 = Date.now();
    const r = await fetch(`${BASE_URL}/api/templates?limit=1`, { headers: baseHeaders() });
    checks.push({ name: 'templateviral /api/templates', ok: r.ok, status: r.status, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: 'templateviral /api/templates', ok: false, error: e.message });
  }
  try {
    const r = await fetchJson(`${BASE_URL}/api/render/status`, { headers: { referer: `${BASE_URL}/id` } });
    checks.push({ name: 'cloud render status', ok: true, data: r.data });
  } catch (e) {
    checks.push({ name: 'cloud render status', ok: false, error: e.message, status: e.status });
  }
  checks.push({ name: 'Chromium binary', ok: Boolean(findChromiumBinary()), path: findChromiumBinary() || null });
  checks.push({ name: 'WebSocket global', ok: typeof WebSocket === 'function', note: typeof WebSocket === 'function' ? 'Node >= 22 terdeteksi' : 'Butuh Node >= 22' });
  res.json({ ok: checks.every((c) => c.ok), checks });
});

// ─── Search, Info, Create ─────────────────────────────────────────────
app.get('/api/search', async (req, res) => {
  try {
    const result = await searchTemplates({
      q: req.query.q || '', tab: req.query.tab || 'semua',
      page: Math.max(1, parseInt(req.query.page, 10) || 1),
      limit: Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 20)),
      app: req.query.app || null,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, source: err.status ? 'upstream' : 'server' });
  }
});

app.get('/api/info/:input', async (req, res) => {
  try {
    const id = parseTemplateId(req.params.input);
    const info = await fetchTemplateDetails(id);
    res.json(info);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, source: err.status ? 'upstream' : 'server' });
  }
});

app.post('/api/create', async (req, res) => {
  try {
    const { url, pick = 1, timeout = 180 } = req.body || {};
    if (!url) return res.status(400).json({ error: 'Field "url" wajib diisi.' });
    const job = createJob('create');
    res.json({ jobId: job.id });
    (async () => {
      try {
        job.status = 'running';
        const result = await createFromUrl(url, { pick, timeout, json: true }, (msg) => jobLog(job, msg));
        jobDone(job, result);
      } catch (err) {
        jobFailed(job, err.status ? `HTTP ${err.status}: ${err.message}` : err.message);
      }
    })();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Export ───────────────────────────────────────────────────────────
app.post('/api/export', upload.array('photos', 20), async (req, res) => {
  const files = req.files || [];
  const cleanup = () => { for (const f of files) { try { fs.unlinkSync(f.path); } catch {} } };

  try {
    const { templateId, res: resStr, fps: fpsStr, timeout: timeoutStr } = req.body || {};
    if (!templateId) { cleanup(); return res.status(400).json({ error: 'Field "templateId" wajib diisi.' }); }
    if (!files.length) { cleanup(); return res.status(400).json({ error: 'Wajib upload minimal 1 foto pada field "photos".' }); }

    const flags = {
      res: parseInt(resStr, 10) || 1080,
      fps: parseInt(fpsStr, 10) || 0,
      timeout: Math.max(10, parseInt(timeoutStr, 10) || 180),
    };

    const id = parseTemplateId(templateId);
    const job = createJob('export');
    job.meta = { templateId: id, photoCount: files.length };
    res.json({ jobId: job.id });

    (async () => {
      try {
        job.status = 'running';
        jobLog(job, `[export] Mengambil detail template #${id}...`);
        const details = await fetchTemplateDetails(id);
        if (details.needsLogin) throw new Error('Template ini bertipe Pro dan memerlukan login akun Pro (mode guest tidak didukung).');
        const required = details.slotCount;
        if (required > 0 && files.length !== required) {
          throw new Error(`Jumlah foto tidak sesuai: template #${id} membutuhkan ${required} slot, tetapi Anda upload ${files.length} file.`);
        }

        const outPath = path.join(OUTPUT_DIR, `${job.id}.mp4`);
        const photoPaths = files.map((f) => f.path);
        const result = await exportViaCloud(details, photoPaths, outPath, flags, (msg) => jobLog(job, msg));

        job.resultPath = outPath;
        jobDone(job, {
          templateId: details.id, title: details.title, engine: details.engine,
          slotsUsed: files.length, ...result, outPath: undefined,
          fileName: `irgxymods-${details.id}.mp4`,
          downloadUrl: `/api/export/${job.id}/result`,
        });
        cleanup();
      } catch (err) {
        cleanup();
        jobFailed(job, err.status ? `HTTP ${err.status}: ${err.message}` : err.message);
      }
    })();
  } catch (err) {
    cleanup();
    res.status(500).json({ error: err.message });
  }
});

// ─── AM XML: Parse & Fetch ────────────────────────────────────────────
app.post('/api/amxml/parse', upload.single('xml'), async (req, res) => {
  const file = req.file;
  const cleanup = () => { if (file) { try { fs.unlinkSync(file.path); } catch {} } };
  if (!file) return res.status(400).json({ error: 'File XML wajib diunggah pada field "xml".' });

  const ext = path.extname(file.originalname).toLowerCase();
  if (!['.xml', '.amxml'].includes(ext)) {
    cleanup();
    return res.status(400).json({ error: `Format tidak didukung: ${ext}. Gunakan .xml atau .amxml.` });
  }

  try {
    const parsed = parseAmXmlFile(file.path);
    const session = loadSession();
    const presetId = `amxml_${crypto.randomBytes(6).toString('hex')}`;
    upsertMyTemplate(session, {
      id: presetId, type: 'amxml-local',
      sourceName: file.originalname,
      title: parsed.scene.title, parsedAt: parsed.parsedAt,
      scene: parsed.scene,
      mediaStats: parsed.mediaStats,
      layerStats: parsed.layerStats,
      isUsableAsTemplate: parsed.isUsableAsTemplate,
      warnings: parsed.warnings,
    });
    cleanup();
    res.json({ ok: true, presetId, savedToSession: SESSION_PATH, ...parsed });
  } catch (err) {
    cleanup();
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/amxml/fetch', async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Field "url" wajib berisi URL http/https.' });

  try {
    const dl = await fetchWithRetry(url, {
      headers: { accept: 'application/xml, text/xml, */*' },
      redirect: 'follow',
    }, { retries: 1, timeoutMs: 30000 });

    const contentType = (dl.headers.get('content-type') || '').toLowerCase();
    const text = await dl.text();
    const looksLikeXml = contentType.includes('xml') || /^\s*<\?xml/i.test(text) || /^\s*<scene[\s>]/i.test(text);

    if (!looksLikeXml) {
      return res.status(415).json({
        error: 'Link tidak mengembalikan konten XML langsung.',
        hint: 'Halaman share Alight Motion biasanya HTML dan butuh aplikasi AM untuk impor. Unduh XML manual dari AM lalu unggah via Opsi A.',
        contentType, preview: text.slice(0, 200),
      });
    }

    const parsed = parseAmXmlString(text, new URL(url).hostname);
    const session = loadSession();
    const presetId = `amxml_${crypto.randomBytes(6).toString('hex')}`;
    upsertMyTemplate(session, {
      id: presetId, type: 'amxml-local',
      sourceName: url, title: parsed.scene.title, parsedAt: parsed.parsedAt,
      scene: parsed.scene,
      mediaStats: parsed.mediaStats,
      layerStats: parsed.layerStats,
      isUsableAsTemplate: parsed.isUsableAsTemplate,
      warnings: parsed.warnings,
    });
    res.json({ ok: true, presetId, savedToSession: SESSION_PATH, ...parsed });
  } catch (err) {
    res.status(err.status || 502).json({
      error: `Gagal mengambil URL: ${err.message}`,
      hint: 'Pastikan link dapat diakses publik dan mengembalikan konten XML.',
    });
  }
});

// ─── Google Drive Proxy ───────────────────────────────────────────────
app.post('/api/gdrive/download', async (req, res) => {
  const { url, fileName } = req.body || {};
  if (!url) return res.status(400).json({ error: 'Field "url" wajib berisi link Google Drive.' });

  try {
    const fileId = extractGoogleDriveFileId(url);
    if (!fileId) {
      return res.status(400).json({
        error: 'Link Google Drive tidak valid. Format didukung: /file/d/ID, /open?id=ID, /uc?id=ID.',
      });
    }

    const directUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;
    const driveResponse = await fetchWithRetry(directUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', Accept: '*/*' },
      redirect: 'follow',
    }, { retries: 2, timeoutMs: 60000 });

    const contentType = driveResponse.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      const html = await driveResponse.text();
      const confirmMatch = html.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/);
      if (confirmMatch) {
        const confirmResponse = await fetchWithRetry(confirmMatch[0], {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
          redirect: 'follow',
        }, { retries: 2, timeoutMs: 60000 });
        if (confirmResponse.ok) return streamDriveResponse(confirmResponse, res, fileName);
      }
    }

    if (!driveResponse.ok) throw new Error(`Google Drive返回 HTTP ${driveResponse.status}`);
    return streamDriveResponse(driveResponse, res, fileName);
  } catch (err) {
    console.error('[gdrive] Download error:', err);
    res.status(err.status || 502).json({
      error: `Gagal mengunduh file dari Google Drive: ${err.message}`,
      hint: 'Pastikan file diatur ke "Anyone with the link" dan link benar.',
    });
  }
});

function streamDriveResponse(driveResponse, res, fileName) {
  const contentType = driveResponse.headers.get('content-type') || 'application/octet-stream';
  const contentLength = driveResponse.headers.get('content-length');
  const contentDisposition = driveResponse.headers.get('content-disposition');

  res.setHeader('Content-Type', contentType);
  if (contentLength) res.setHeader('Content-Length', contentLength);
  if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition);
  else if (fileName) res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);

  const reader = driveResponse.body.getReader();
  const pump = async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  };
  pump().catch((err) => { console.error('[gdrive] Stream error:', err); res.destroy(); });
}

// ─── SSE & Job Status ─────────────────────────────────────────────────
app.get('/api/jobs/:jobId/events', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan atau sudah kedaluwarsa.' });
  attachSSE(req, res, job);
});

app.get('/api/export/:jobId/events', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.type !== 'export') return res.status(404).json({ error: 'Job export tidak ditemukan.' });
  attachSSE(req, res, job);
});

app.get('/api/export/:jobId/result', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.type !== 'export') return res.status(404).json({ error: 'Job tidak ditemukan.' });
  if (job.status !== 'done') return res.status(409).json({ error: `Job belum selesai (status: ${job.status}).` });
  if (!job.resultPath || !fs.existsSync(job.resultPath)) {
    return res.status(410).json({ error: 'File hasil sudah kedaluwarsa atau sudah diunduh.' });
  }
  const fileName = job.meta.result?.fileName || `irgxymods-${job.meta.templateId}.mp4`;
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.sendFile(job.resultPath);
});

app.get('/api/jobs/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan.' });
  res.json({ id: job.id, type: job.type, status: job.status, logs: job.logs, error: job.error, result: job.meta.result || null, createdAt: job.createdAt });
});

// ─── Session ──────────────────────────────────────────────────────────
app.get('/api/session', (req, res) => {
  try {
    const s = loadSession();
    res.json({ myTemplates: s.myTemplates, hiddenMine: s.hiddenMine, seed: s.seed, sessionPath: SESSION_PATH });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/session', (req, res) => {
  try {
    if (fs.existsSync(SESSION_PATH)) fs.unlinkSync(SESSION_PATH);
    res.json({ ok: true, message: 'Session dihapus.' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Static Files ─────────────────────────────────────────────────────
app.use(express.static(PUBLIC_DIR));

// ─── Multer Error Handler ─────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const statusMap = {
      'LIMIT_FILE_SIZE': { status: 413, message: 'File terlalu besar (maks 50MB per file).' },
      'LIMIT_FILE_COUNT': { status: 400, message: 'Jumlah file melebihi batas (maks 20 file).' },
      'LIMIT_UNEXPECTED_FILE': { status: 400, message: `Field file tidak dikenali: "${err.field}". Gunakan field yang benar.` },
    };
    const mapped = statusMap[err.code] || { status: 400, message: `Upload error: ${err.message}` };
    return res.status(mapped.status).json({ error: mapped.message });
  }
  if (err && /Format tidak didukung/i.test(err.message)) {
    return res.status(400).json({ error: err.message });
  }
  console.error('[server error]', err);
  res.status(500).json({ error: err.message || 'Internal Server Error' });
});

// ─── 404 Fallback ─────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: `Endpoint tidak ditemukan: ${req.method} ${req.originalUrl}`,
    hint: 'Endpoint tersedia: /api/health, /api/diagnose, /api/search, /api/info/:id, /api/create, /api/export, /api/amxml/parse, /api/amxml/fetch, /api/gdrive/download, /api/jobs/:id, /api/session',
  });
});

// ─── Start ────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  irgxymods v3.0 — PREMIUM EDITION                            ║');
  console.log(`║  http://localhost:${PORT}${' '.repeat(Math.max(0, 38 - String(PORT).length))}║`);
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`  Upload dir : ${UPLOAD_DIR}`);
  console.log(`  Output dir : ${OUTPUT_DIR}`);
  console.log(`  Node       : ${process.version}`);
  console.log(`  WebSocket  : ${typeof WebSocket === 'function' ? '✓ tersedia' : '✗ butuh Node >= 22'}`);
  console.log(`  Chromium   : ${findChromiumBinary() || '✗ tidak ditemukan (cloud-only)'}`);
  console.log('');
});

process.on('SIGTERM', () => { console.log('\nShutting down gracefully...'); process.exit(0); });