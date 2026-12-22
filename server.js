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
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.opus', '.flac']);
const XML_EXTS = new Set(['.xml', '.amxml']);
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY_MB = IS_VERCEL ? 4.4 : 50;

for (const dir of [UPLOAD_DIR, OUTPUT_DIR, path.dirname(SESSION_PATH)]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}

// ─── Dynamic import of ESM lib/templateviral.mjs ──────────────────
let _tvModule = null;
async function getTV() {
  if (_tvModule) return _tvModule;
  _tvModule = await import('./lib/templateviral.mjs');
  return _tvModule;
}

// ─── Utilities ────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const baseHeaders = (extra = {}) => ({ 'user-agent': USER_AGENT, 'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7', ...extra });
function log(tag, msg) { console.log(`[${new Date().toISOString()}] [${tag}] ${msg}`); }
function safeUnlink(p) { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch {} }

// ─── Session ──────────────────────────────────────────────────────
function loadSession() {
  try {
    if (!fs.existsSync(SESSION_PATH)) return { myTemplates: [], hiddenMine: [], seed: Math.floor(Math.random() * 2e9) };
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

// ─── Plain HTTP helpers (untuk endpoint non-templateviral: GDrive, dll) ──
async function fetchWithRetry(url, options = {}, { retries = 3, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal, headers: baseHeaders(options.headers || {}) });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(ra) && ra > 0 ? Math.min(30000, ra * 1000) : Math.min(15000, 800 * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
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
    /drive\.google\.com\/uc\?[^#]*id=([a-zA-Z0-9_-]+)/,
    /drive\.google\.com\/uc\?export=download&id=([a-zA-Z0-9_-]+)/,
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
  const ext = path.extname(filePath).toLowerCase();
  return ({
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
    '.avif': 'image/avif',
  }[ext] || 'application/octet-stream');
}

function readImageDimensions(buf, fallback = { width: 1080, height: 1080 }) {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { off += 2; continue; }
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
    const id = (idMatch && idMatch[1]) || ['templateId', 'template_id', 'create_id'].map((k) => u.searchParams.get(k)).find((v) => /^\d{15,25}$/.test(v || ''));
    if (id) return { url: `https://www.capcut.com/template-detail/${id}`, kind: 'template', app: 'capcut' };
    return cleanedPath.length > 2 ? { url: `https://${u.hostname.toLowerCase()}${cleanedPath}`, kind: 'template', app: 'capcut' } : null;
  }

  if (host === 'alight.link' || host === 'alight.page.link') {
    return pathname.length >= 3 ? { url: `https://${host}${pathname}${u.search}`, kind: 'template', app: 'alight-motion' } : null;
  }

  const amShare = /\/share\/u\/[A-Za-z0-9_-]+\/p\/[A-Za-z0-9_-]+/.exec(pathname);
  if (amShare) {
    return { url: `https://${u.hostname.toLowerCase()}${pathname.slice(0, amShare.index + amShare[0].length)}`, kind: 'template', app: 'alight-motion' };
  }

  if (['vt.tiktok.com', 'vm.tiktok.com', 'vt.tt.site', 'vm.tt.site'].includes(host) ||
      ((host === 'tiktok.com' || host === 'tt.site') && /^\/t\/[A-Za-z0-9_-]+/i.test(pathname)) ||
      (host === 'tt.site' && /^\/[A-Za-z0-9_-]{4,}/i.test(pathname))) {
    return { url: u.href, kind: 'social', platform: 'tiktok' };
  }

  if (host === 'tiktok.com' || host === 'm.tiktok.com') {
    const m = /\/(?:@([^/]+)\/)?(?:video|photo|v)\/(\d{15,25})/i.exec(pathname);
    if (m) {
      return { url: m[1] ? `https://www.tiktok.com/@${m[1].replace(/^@/, '')}/video/${m[2]}` : `https://www.tiktok.com/video/${m[2]}`, kind: 'social', platform: 'tiktok' };
    }
    const itemId = u.searchParams.get('item_id') || u.searchParams.get('aweme_id');
    if (itemId && /^\d{15,25}$/.test(itemId)) return { url: `https://www.tiktok.com/video/${itemId}`, kind: 'social', platform: 'tiktok' };
  }

  if (host === 'youtu.be' && /^\/[A-Za-z0-9_-]{11}(?:[/?#]|$)/.test(pathname)) {
    return { url: `https://www.youtube.com/watch?v=${pathname.slice(1, 12)}`, kind: 'social', platform: 'youtube' };
  }

  if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return { url: `https://www.youtube.com/watch?v=${v}`, kind: 'social', platform: 'youtube' };
    const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(pathname);
    if (m) return { url: `https://www.youtube.com/watch?v=${m[1]}`, kind: 'social', platform: 'youtube' };
  }

  return null;
}

// ─── Template API via lib/templateviral.mjs ───────────────────────
function mapModuleTemplateToLegacy(t) {
  const isProject = Array.isArray(t.projects) && t.projects.length > 1;
  return {
    id: String(t.id),
    title: t.title || '',
    app: t.app || null,
    tier: t.tier || 'free',
    url: t.pageUrl || `${BASE_URL}/id/t/${encodeURIComponent(t.id)}`,
    type: isProject ? 'project' : 'foto',
    slots: t.photoSlots ?? null,
    projectCount: isProject ? t.projects.length : null,
    ratio: t.ratio || extractAspect(t.width, t.height),
    width: t.width || null,
    height: t.height || null,
    duration_s: t.durationSeconds ?? null,
    thumbnailUrl: t.coverUrl || `${BASE_URL}/api/t/${encodeURIComponent(t.id)}/cover.webp`,
    previewUrl: t.previewUrl || null,
  };
}

async function searchTemplates({ q = '', tab = 'semua', page = 1, limit = 20, app = null }) {
  const tv = await getTV();
  const session = loadSession();
  const query = String(q || '').trim();
  const tabKind = tab === 'saya' || tab === 'mine' ? 'mine' : 'all';
  const mineIds = (session.myTemplates || []).map((i) => i.id).filter((id) => id && /^\d+$/.test(String(id)));

  if (tabKind === 'mine' && !mineIds.length) {
    return { query, tab, page, limit, total: 0, counts: { all: 0, ai: 0, mine: 0 }, next: null, items: [] };
  }

  const result = await tv.listTemplates({
    kind: tabKind,
    app: app === 'alight-motion' || app === 'capcut' ? app : undefined,
    query: query || undefined,
    seed: tabKind === 'all' && !query ? session.seed : undefined,
    offset: (page - 1) * limit,
    limit,
    mine: tabKind === 'mine' ? [...new Set(mineIds)] : undefined,
    hide: session.hiddenMine?.length ? session.hiddenMine : undefined,
  });

  const items = (result.items || []).map(mapModuleTemplateToLegacy);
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

async function fetchTemplateDetails(id) {
  const tv = await getTV();
  const [meta, jobRaw] = await Promise.all([
    tv.templateDetail(id),
    tv.templateJob(id).catch(() => null),
  ]);

  const engine = jobRaw?.engine === 'am' ? 'am' : (meta.app === 'alight-motion' ? 'am' : 'capcut');
  const rawSlots = jobRaw?.slots || [];
  const slots = rawSlots.map((s, idx) => ({
    index: idx + 1,
    key: s.key || null,
    type: s.type || 'photo',
    width: s.width || null,
    height: s.height || null,
    ratio: extractAspect(s.width, s.height),
    startSec: Number((s.startSeconds || 0).toFixed(3)),
  }));

  return {
    id: String(meta.id),
    title: meta.title || '',
    app: meta.app || null,
    engine,
    tier: meta.tier || 'free',
    needsLogin: meta.tier === 'pro',
    ratio: meta.ratio || extractAspect(meta.width, meta.height),
    width: jobRaw?.width || meta.width || null,
    height: jobRaw?.height || meta.height || null,
    fps: jobRaw?.fps || null,
    duration_s: meta.durationSeconds ?? jobRaw?.durationSeconds ?? null,
    slotCount: slots.length || meta.photoSlots || 0,
    slots,
    author: meta.author || null,
    url: meta.pageUrl || `${BASE_URL}/id/t/${encodeURIComponent(meta.id)}`,
    thumbnailUrl: meta.coverUrl || `${BASE_URL}/api/t/${encodeURIComponent(meta.id)}/cover.webp`,
    previewUrl: meta.previewUrl || null,
  };
}

// ─── Create from URL ──────────────────────────────────────────────
async function createFromUrl(rawUrl, flags, onLog) {
  const logFn = (m) => onLog?.(m);
  const parsed = normalizeCreateUrl(rawUrl);
  if (!parsed) throw new Error('Link tidak valid. Format didukung: CapCut, Alight Motion, TikTok, YouTube.');
  const tv = await getTV();
  const session = loadSession();
  let targetLink = parsed.url;
  let sourcePost = null;

  if (parsed.kind === 'social') {
    logFn(`Memindai ${parsed.platform}: ${parsed.url}`);
    const resolved = await tv.resolveLink(parsed.url);
    const presets = resolved.presets || [];
    if (!presets.length) {
      return { status: 'no_preset_found', sourceUrl: parsed.url, post: resolved.post || null, message: 'Tidak ada preset ditemukan pada postingan ini.' };
    }
    const chosen = presets[Math.min(Math.max(0, flags.pick - 1), presets.length - 1)];
    if (chosen.awaitingReview) {
      return { status: 'awaiting_review', preset: chosen, message: 'Preset menunggu review admin.' };
    }
    targetLink = chosen.link;
    if (chosen.existingTemplate) {
      logFn(`Preset sudah ada sebagai template #${chosen.existingTemplate.id}`);
      const details = await fetchTemplateDetails(chosen.existingTemplate.id).catch(() => null);
      return {
        status: 'exists',
        id: String(chosen.existingTemplate.id),
        url: details?.url || `${BASE_URL}/id/t/${encodeURIComponent(chosen.existingTemplate.id)}`,
        title: details?.title || chosen.existingTemplate.title || null,
        ratio: details?.ratio || chosen.existingTemplate.ratio || null,
        slots: details?.slotCount ?? chosen.existingTemplate.photoSlots ?? null,
        duration_s: details?.duration_s ?? chosen.existingTemplate.durationSeconds ?? null,
      };
    }
    const post = resolved.post || {};
    if (post.url) sourcePost = { url: post.url, platform: post.platform, author: post.author, title: post.title };
    logFn(`Preset ditemukan: ${targetLink}`);
  } else {
    logFn(`Mengirim link ${parsed.app}: ${targetLink}`);
  }

  const queued = await tv.importCreate(targetLink, sourcePost);

  if (queued.status === 'exists') {
    const first = (queued.templates && queued.templates[0]) || null;
    const firstId = queued.template || first?.id;
    if (firstId) {
      const details = await fetchTemplateDetails(firstId).catch(() => null);
      return {
        status: 'exists', id: String(firstId),
        url: details?.url || `${BASE_URL}/id/t/${encodeURIComponent(firstId)}`,
        title: details?.title || first?.title || null,
        ratio: details?.ratio || first?.ratio || null,
        slots: details?.slotCount ?? first?.slots ?? null,
        duration_s: details?.duration_s ?? first?.duration_s ?? null,
      };
    }
  }

  if (queued.id) upsertMyTemplate(session, { id: queued.id, app: parsed.app, status: queued.status });

  const deadline = Date.now() + (flags.timeout || 180) * 1000;
  let state = queued;
  while (queued.id && ['queued', 'building'].includes(state.status) && Date.now() < deadline) {
    logFn(`Status: ${state.status}${state.position ? ` (antrian #${state.position})` : ''}${state.step ? ` — ${state.step}` : ''}`);
    await sleep(2500);
    try {
      state = await tv.importGet(queued.id);
      upsertMyTemplate(session, { id: queued.id, status: state.status, template: state.template || null, projects: state.templates || null });
      if (state.status === 'error') throw new Error(state.error || 'Import gagal.');
    } catch (err) {
      if (err.code === 'NOT_FOUND' || err.status === 404) {
        session.myTemplates = session.myTemplates.filter((i) => i.id !== queued.id);
        saveSession(session);
        throw new Error('Import kedaluwarsa atau tidak ditemukan (404).');
      }
      throw err;
    }
  }

  if (['queued', 'building'].includes(state.status)) {
    throw new Error(`Timeout setelah ${flags.timeout || 180}s. Status: ${state.status}.`);
  }

  const createdId = state.template || (Array.isArray(state.templates) && state.templates[0]?.id);
  const details = createdId ? await fetchTemplateDetails(createdId).catch(() => null) : null;
  return {
    status: state.status,
    id: createdId ? String(createdId) : null,
    url: createdId ? `${BASE_URL}/id/t/${encodeURIComponent(createdId)}` : null,
    title: details?.title || state.title || null,
    ratio: details?.ratio || null,
    slots: details?.slotCount ?? null,
    duration_s: details?.duration_s ?? null,
  };
}

// ─── Cloud Export via lib/templateviral.mjs ───────────────────────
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

async function exportViaCloud(details, photoFiles, outPath, flags, onLog) {
  const tv = await getTV();
  onLog?.('Mengecek status cloud render…');
  const status = await tv.renderStatus();
  if (!status.userExportEnabled) {
    throw Object.assign(new Error('Cloud render tidak aktif untuk guest di server ini.'), { cloudUnavailable: true, code: 'CLOUD_LOCKED' });
  }

  const slots = details.slots.map((slot, idx) => {
    const filePath = photoFiles[idx] || photoFiles[photoFiles.length - 1];
    const buf = fs.readFileSync(filePath);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const dims = readImageDimensions(buf, { width: slot.width || details.width || 1080, height: slot.height || details.height || 1080 });
    return {
      key: slot.key, buf, sha, name: path.basename(filePath),
      type: getMimeType(filePath),
      info: { width: dims.width, height: dims.height, kind: 'photo' },
    };
  });

  onLog?.('Mengecek SHA-256 di server…');
  const check = await tv.blobCheck(slots.map((s) => s.sha));
  const missing = new Set(Array.isArray(check.missing) ? check.missing : []);
  const toUpload = slots.filter((s) => missing.has(s.sha));

  if (toUpload.length) {
    onLog?.(`Mengupload ${toUpload.length} foto baru…`);
    const done = new Set();
    for (const item of toUpload) {
      if (done.has(item.sha)) continue;
      let state = null;
      try { state = await tv.blobPart(item.sha); } catch {}
      if (state?.done) { onLog?.(`Sudah ada: ${item.name}`); done.add(item.sha); continue; }

      if (!state) {
        const res = await tv.blobPut(item.sha, item.buf, 0, item.buf.length);
        if (!res?.done && res?.have && res.have < item.buf.length) {
          // Chunked continued
          let have = Number(res.have) || 0;
          const CHUNK = 8 * 1024 * 1024;
          while (have < item.buf.length) {
            const end = Math.min(item.buf.length, have + CHUNK);
            const part = item.buf.subarray(have, end);
            const rr = await tv.blobPut(item.sha, part, have, item.buf.length);
            if (rr?.done) break;
            have = Number(rr?.have) || end;
          }
        }
      } else {
        let have = Number(state.have) || 0;
        const CHUNK = 8 * 1024 * 1024;
        while (have < item.buf.length) {
          const end = Math.min(item.buf.length, have + CHUNK);
          const part = item.buf.subarray(have, end);
          const rr = await tv.blobPut(item.sha, part, have, item.buf.length);
          if (rr?.done) break;
          have = Number(rr?.have) || end;
        }
      }
      done.add(item.sha);
      onLog?.(`Tersimpan: ${item.name} (${(item.buf.length / 1024).toFixed(1)} KB)`);
    }
  }

  const output = buildOutputConfig(details, flags);
  const slotsPayload = {};
  for (const s of slots) {
    slotsPayload[s.key] = { sha: s.sha, kind: 'photo', info: s.info, crop: null, trimStartSec: 0, volume: 1, type: s.type, name: s.name };
  }

  onLog?.(`Mengirim job render (${output.width}×${output.height} @ ${output.fps}fps)…`);
  const job = await tv.renderSubmit({ templateId: details.id, mode: 'export', output, slots: slotsPayload, texts: {} });
  if (!job?.id) throw new Error('Server tidak mengembalikan job ID.');
  onLog?.(`Job dibuat: ${job.id}`);

  const deadline = Date.now() + flags.timeout * 1000;
  let finalState = null;
  while (Date.now() < deadline) {
    await sleep(2500);
    try {
      const data = await tv.renderJob(job.id);
      if (data.state === 'done') { finalState = data; break; }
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
  const videoBuf = await tv.renderResult(job.id);
  if (!videoBuf || !videoBuf.length) throw new Error('Hasil render kosong.');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, videoBuf);

  return {
    bytes: videoBuf.length,
    width: finalState.meta?.width || output.width,
    height: finalState.meta?.height || output.height,
    fps: finalState.meta?.fps || output.fps,
  };
}

// ─── AM XML URL Resolver ──────────────────────────────────────────
function looksLikeXml(text, contentType = '') {
  if (/xml/i.test(contentType)) return true;
  const t = String(text || '').trimStart();
  return /^<\?xml/i.test(t) || /^<scene[\s>]/i.test(t) || /^<am-scene[\s>]/i.test(t);
}

function extractEmbeddedSceneXml(html) {
  const m = String(html || '').match(/<scene[\s\S]*?<\/scene>/i);
  if (m && m[0] && m[0].length > 40) return `<?xml version="1.0" encoding="utf-8"?>\n${m[0]}`;
  return null;
}

function extractCandidateXmlUrls(html, baseUrl) {
  const urls = new Set();
  const str = String(html || '');
  const patterns = [
    /https?:\/\/[^\s"'<>]+\.xml(?:\?[^\s"'<>]*)?/gi,
    /https?:\/\/drive\.google\.com\/[^\s"'<>]+/gi,
    /https?:\/\/[^\s"'<>]*(?:amxml|project|download|export|share)[^\s"'<>]*/gi,
  ];
  for (const pat of patterns) {
    for (const raw of str.match(pat) || []) {
      const cleanUrl = raw.replace(/\\u0026/g, '&').replace(/&amp;/g, '&').replace(/[\\"')}\]]+$/g, '');
      try {
        const abs = new URL(cleanUrl, baseUrl).href;
        if (/alightcreative\.com|drive\.google\.com|\.xml/i.test(abs)) urls.add(abs);
      } catch {}
    }
  }
  return [...urls].slice(0, 6);
}

async function downloadGoogleDriveXml(url) {
  const fileId = extractGoogleDriveFileId(url);
  if (!fileId) throw new Error('Link Google Drive tidak valid. Format: /file/d/ID, /open?id=ID, /uc?id=ID.');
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
    const m = text.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/)
      || text.match(/https:\/\/drive\.usercontent\.google\.com\/download\?id=([a-zA-Z0-9_-]+)&export=download&confirm=([^"&]+)/);
    if (m) {
      const confirmUrl = m[0].startsWith('http') ? m[0] : `https://drive.google.com/uc?export=download&confirm=${m[1]}&id=${m[2]}`;
      const r2 = await fetchWithRetry(confirmUrl, { headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'follow' }, { retries: 2, timeoutMs: 90000 });
      text = await r2.text();
    }
  }

  if (!looksLikeXml(text, ct)) {
    throw Object.assign(new Error('Google Drive tidak mengembalikan XML'), {
      hint: 'Pastikan: (1) File di Google Drive adalah XML Alight Motion, (2) Sharing diatur "Anyone with the link".',
      preview: text.slice(0, 200),
    });
  }
  return text;
}

async function resolveAmXmlOrTemplate(rawUrl, onLog) {
  const cleaned = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(cleaned)) throw new Error('URL http/https wajib diisi');
  const logFn = (m) => onLog?.(m);

  if (/drive\.google\.com/i.test(cleaned)) {
    logFn('Mengambil XML dari Google Drive…');
    const xml = await downloadGoogleDriveXml(cleaned);
    return { mode: 'xml', parsed: parseAmXmlString(xml, 'from-gdrive.xml') };
  }

  logFn(`Mengambil URL: ${cleaned.slice(0, 90)}…`);
  const res = await fetchWithRetry(cleaned, { headers: { accept: 'application/xml, text/xml, application/json, text/html, */*' }, redirect: 'follow' }, { retries: 2, timeoutMs: 60000 });
  const finalUrl = res.url || cleaned;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();

  if (looksLikeXml(text, ct)) {
    logFn('XML langsung terdeteksi.');
    return { mode: 'xml', parsed: parseAmXmlString(text, new URL(finalUrl).hostname) };
  }

  const embedded = extractEmbeddedSceneXml(text);
  if (embedded) {
    logFn('XML tertanam ditemukan di dalam halaman.');
    return { mode: 'xml', parsed: parseAmXmlString(embedded, 'embedded-am.xml') };
  }

  const candidates = extractCandidateXmlUrls(text, finalUrl);
  for (const cand of candidates) {
    try {
      if (/drive\.google\.com/i.test(cand)) {
        const xml = await downloadGoogleDriveXml(cand);
        logFn('XML ditemukan via link Google Drive di halaman.');
        return { mode: 'xml', parsed: parseAmXmlString(xml, 'from-gdrive-link.xml') };
      }
      const rc = await fetchWithRetry(cand, { headers: { accept: 'application/xml, text/xml, */*' }, redirect: 'follow' }, { retries: 1, timeoutMs: 30000 });
      const cct = (rc.headers.get('content-type') || '').toLowerCase();
      const ctext = await rc.text();
      if (looksLikeXml(ctext, cct)) {
        logFn('XML ditemukan via kandidat URL di halaman.');
        return { mode: 'xml', parsed: parseAmXmlString(ctext, new URL(cand).hostname) };
      }
    } catch {}
  }

  const isAmLink = /alight\.link|alight\.page\.link|alightcreative\.com/i.test(finalUrl) || /alight\.link|alightcreative\.com/i.test(cleaned);
  if (isAmLink) {
    const variants = [];
    try {
      const u = new URL(finalUrl);
      if (!/\/am\/share\//.test(u.pathname) && /\/share\//.test(u.pathname)) {
        const u2 = new URL(finalUrl);
        u2.pathname = u2.pathname.replace('/share/', '/am/share/');
        variants.push(u2.href);
      } else if (/\/am\/share\//.test(u.pathname)) {
        variants.push(`${u.origin}${u.pathname}/download`);
        variants.push(`${u.origin}${u.pathname}?format=xml`);
        variants.push(`${u.origin}${u.pathname}?download=1`);
      }
    } catch {}

    for (const v of variants) {
      try {
        logFn(`Mencoba endpoint AM: ${v.slice(0, 80)}…`);
        const rv = await fetchWithRetry(v, { headers: { accept: 'application/xml, text/xml, */*' }, redirect: 'follow' }, { retries: 1, timeoutMs: 25000 });
        const vct = (rv.headers.get('content-type') || '').toLowerCase();
        const vtext = await rv.text();
        if (looksLikeXml(vtext, vct)) return { mode: 'xml', parsed: parseAmXmlString(vtext, 'from-am-endpoint.xml') };
      } catch {}
    }

    try {
      logFn('XML langsung tidak tersedia dari halaman AM; mencoba impor via mesin cloud…');
      const imported = await createFromUrl(cleaned, { pick: 1, timeout: 35 }, (m) => logFn(m));
      if (imported && imported.id) {
        const details = await fetchTemplateDetails(imported.id);
        return { mode: 'template', templateId: String(imported.id), details };
      }
    } catch (err) {
      logFn(`Import fallback gagal: ${err.message}`);
    }
  }

  throw Object.assign(new Error('URL tidak mengembalikan XML Alight Motion yang valid'), {
    hint: 'Gunakan direct link file .xml, link Google Drive publik, atau link share Alight Motion yang valid. Jika link AM memerlukan login/aplikasi, export XML dari aplikasi Alight Motion lalu upload di sini.',
    preview: text.slice(0, 240),
  });
}

// ─── FFmpeg AM XML Renderer (tidak berubah) ───────────────────────
function sanitizeHexColor(color, fallback = '000000') {
  const c = String(color || '').replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(c)) return c;
  if (/^[0-9a-fA-F]{3}$/.test(c)) return c[0] + c[0] + c[1] + c[1] + c[2] + c[2];
  return fallback;
}
function numSafe(v, fallback = 0) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }

function buildPiecewiseExpr(keyframes, defaultVal, timeScale = 1000) {
  const kfs = Array.isArray(keyframes) ? keyframes.filter(Boolean) : [];
  if (!kfs.length) return String(numSafe(defaultVal));
  const pts = kfs.map((k) => ({ t: numSafe(k.t, 0) / timeScale, v: Number(String(k.v).split(',')[0]) })).filter((p) => Number.isFinite(p.v));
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

function runFfmpeg(args, timeoutMs = 50000) {
  return new Promise((resolve, reject) => {
    const bin = FFMPEG_PATH || 'ffmpeg';
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('FFmpeg timeout')); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 12000) stderr = stderr.slice(-12000); });
    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`Gagal menjalankan FFmpeg: ${err.message}`)); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve({ stdout, stderr }); else reject(new Error(`FFmpeg exit ${code}: ${stderr.slice(-800)}`)); });
  });
}

async function renderAmXmlToVideo({ parsed, photoMap, audioFile, audioVolume = 1, res = 0, fps = 0, onLog }) {
  const logFn = (m) => onLog?.(m);
  const sceneW = parsed.scene.width || 1080;
  const sceneH = parsed.scene.height || 1920;
  const durationSec = Math.max(0.5, Math.min(30, parsed.scene.durationSec || 5));
  const srcFps = parsed.scene.fps || 30;
  const shortSide = Math.min(sceneW, sceneH);
  const targetRes = Number(res) > 0 ? Number(res) : shortSide;
  const scale = targetRes < shortSide ? targetRes / shortSide : 1;
  const outW = Math.max(2, Math.round(sceneW * scale) & ~1);
  const outH = Math.max(2, Math.round(sceneH * scale) & ~1);
  const outFps = Number(fps) > 0 ? Math.min(60, Math.max(15, Number(fps))) : Math.min(60, Math.max(15, srcFps));
  const bgHex = sanitizeHexColor(parsed.scene.bgcolor, '000000');

  const renderLayers = [];
  for (const m of parsed.media) {
    const file = photoMap.get(m.index) || photoMap.get(String(m.index));
    if (!file || m.category === 'audio') continue;
    const layer = m.layer || {};
    const tr = layer.transform || { x: sceneW / 2, y: sceneH / 2, scaleX: 100, scaleY: 100, rotation: 0, opacity: 100, keyframes: {} };
    renderLayers.push({
      media: m, file,
      startSec: Math.max(0, (layer.startTimeMs ?? 0) / 1000),
      endSec: Math.min(durationSec, layer.endTimeMs ? layer.endTimeMs / 1000 : durationSec),
      transform: tr,
    });
  }
  if (!renderLayers.length) throw new Error('Minimal 1 foto harus diunggah untuk slot media pada XML.');

  const outPath = path.join(OUTPUT_DIR, `amxml-${crypto.randomBytes(6).toString('hex')}.mp4`);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const buildArgs = (crf = 23, maxScale = 1) => {
    const W = Math.max(2, Math.round(outW * maxScale) & ~1);
    const H = Math.max(2, Math.round(outH * maxScale) & ~1);
    const args = ['-y'];
    args.push('-f', 'lavfi', '-i', `color=c=0x${bgHex}:s=${W}x${H}:r=${outFps}:d=${durationSec}`);

    let inputIdx = 1;
    for (const lyr of renderLayers) { args.push('-i', lyr.file.path); lyr._inputIdx = inputIdx++; }
    let audioIdx = -1;
    if (audioFile) { args.push('-i', audioFile.path); audioIdx = inputIdx++; }

    const fc = [];
    fc.push(`[0:v]format=yuv420p[bg0]`);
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

      let scaleXExpr, scaleYExpr, rotExpr, opExpr, locXExpr, locYExpr;

      if (hasScaleKf) {
        const sxKfs = kfs.scale.map((k) => ({ t: k.t, v: `${Number(String(k.v).split(',')[0]) * fitScale}` }));
        const syKfs = kfs.scale.map((k) => { const parts = String(k.v).split(','); return { t: k.t, v: `${(parts[1] !== undefined ? Number(parts[1]) : Number(parts[0])) * fitScale}` }; });
        scaleXExpr = buildPiecewiseExpr(sxKfs, baseSX * fitScale * 100);
        scaleYExpr = buildPiecewiseExpr(syKfs, baseSY * fitScale * 100);
      } else {
        scaleXExpr = String(baseSX * fitScale * 100);
        scaleYExpr = String(baseSY * fitScale * 100);
      }
      rotExpr = hasRotKf ? buildPiecewiseExpr(kfs.rotation.map((k) => ({ t: k.t, v: Number(k.v) })), numSafe(tr.rotation, 0)) : String(numSafe(tr.rotation, 0));
      opExpr = hasOpKf ? buildPiecewiseExpr(kfs.opacity.map((k) => ({ t: k.t, v: Number(k.v) })), numSafe(tr.opacity, 100)) : String(numSafe(tr.opacity, 100));
      if (hasLocKf) {
        const xKfs = kfs.location.map((k) => ({ t: k.t, v: Number(String(k.v).split(',')[0]) * fitScale }));
        const yKfs = kfs.location.map((k) => ({ t: k.t, v: Number(String(k.v).split(',')[1] ?? sceneH / 2) * fitScale }));
        locXExpr = buildPiecewiseExpr(xKfs, numSafe(tr.x, sceneW / 2) * fitScale);
        locYExpr = buildPiecewiseExpr(yKfs, numSafe(tr.y, sceneH / 2) * fitScale);
      } else {
        locXExpr = String(numSafe(tr.x, sceneW / 2) * fitScale);
        locYExpr = String(numSafe(tr.y, sceneH / 2) * fitScale);
      }

      fc.push(`[${lyr._inputIdx}:v]scale=w='max(2,trunc(iw*(${scaleXExpr})/100))':h='max(2,trunc(ih*(${scaleYExpr})/100))':eval=frame,format=rgba[sc${i}]`);
      const rotFilter = hasRotKf ? `rotate='(${rotExpr})*PI/180':ow=rotw(iw):oh=roth(ih):c=none:eval=frame` : `rotate='(${rotExpr})*PI/180':ow=rotw(iw):oh=roth(ih):c=none`;
      fc.push(`[sc${i}]${rotFilter},colorchannelmixer=aa='max(0,min(1,(${opExpr})/100))'[rot${i}]`);

      const startSec = Math.max(0, lyr.startSec);
      const endSec = Math.max(startSec + 0.05, lyr.endSec);
      fc.push(`[${lastLabel}][rot${i}]overlay=x='(${locXExpr})-overlay_w/2':y='(${locYExpr})-overlay_h/2':enable='between(t,${startSec.toFixed(3)},${endSec.toFixed(3)})':shortest=0[v${i}]`);
      lastLabel = `v${i}`;
    });

    if (audioIdx >= 0) {
      const vol = Math.max(0, Math.min(4, Number(audioVolume) || 1));
      fc.push(`[${audioIdx}:a]volume=${vol},apad[aout]`);
    }
    args.push('-filter_complex', fc.join(';'));
    args.push('-map', `[${lastLabel}]`);
    if (audioIdx >= 0) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-t', String(durationSec));
    else args.push('-an', '-t', String(durationSec));
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath);
    return args;
  };

  logFn(`Merender video ${outW}×${outH} @ ${outFps}fps (${durationSec}s)…`);
  await runFfmpeg(buildArgs(23, 1), 50000);
  let stat = fs.statSync(outPath);
  const MAX_SAFE_BYTES = 3_200_000;
  if (stat.size > MAX_SAFE_BYTES) {
    logFn('Ukuran video besar, mengoptimalkan kompresi…');
    safeUnlink(outPath);
    await runFfmpeg(buildArgs(31, 0.75), 50000);
    stat = fs.statSync(outPath);
    if (stat.size > MAX_SAFE_BYTES) {
      logFn('Optimasi lanjutan (CRF 35, skala 0.6)…');
      safeUnlink(outPath);
      await runFfmpeg(buildArgs(35, 0.6), 50000);
      stat = fs.statSync(outPath);
    }
  }
  return { outPath, bytes: stat.size, width: outW, height: outH, fps: outFps, durationSec };
}

// ─── Express App ──────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: `${MAX_BODY_MB}mb` }));
app.use(express.urlencoded({ extended: true, limit: `${MAX_BODY_MB}mb` }));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_BODY_MB * 1024 * 1024, files: IS_VERCEL ? 16 : 30 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (IMAGE_EXTS.has(ext) || AUDIO_EXTS.has(ext) || XML_EXTS.has(ext)) cb(null, true);
    else cb(new Error(`Format tidak didukung: ${ext}`));
  },
});
const uploadAny = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_BODY_MB * 1024 * 1024, files: IS_VERCEL ? 16 : 30 },
});

// ─── Health / Diagnostic ──────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'irgxymods', version: '6.2.0', node: process.version, vercel: IS_VERCEL, maxBodyMB: MAX_BODY_MB, ffmpeg: FFMPEG_PATH, time: new Date().toISOString() });
});

app.get('/api/diagnose', async (req, res) => {
  const checks = [];
  try {
    const tv = await getTV();
    const t0 = Date.now();
    await tv.listTemplates({ limit: 1 });
    checks.push({ name: 'templateviral API (v2 encrypted)', ok: true, ms: Date.now() - t0 });
  } catch (e) {
    checks.push({ name: 'templateviral API (v2 encrypted)', ok: false, error: e.message, code: e.code });
  }
  try {
    const tv = await getTV();
    const status = await tv.renderStatus();
    checks.push({ name: 'cloud render', ok: true, data: status });
  } catch (e) {
    checks.push({ name: 'cloud render', ok: false, error: e.message, code: e.code });
  }
  try {
    const tv = await getTV();
    const wm = await tv.watermarkConfig();
    checks.push({ name: 'watermark config', ok: true, data: wm });
  } catch (e) {
    checks.push({ name: 'watermark config', ok: false, error: e.message });
  }
  checks.push({ name: 'WebSocket', ok: typeof WebSocket === 'function' });
  checks.push({ name: 'FFmpeg', ok: Boolean(FFMPEG_PATH), note: FFMPEG_PATH || 'tidak ditemukan' });
  checks.push({ name: 'Filesystem', ok: true, note: `upload=${UPLOAD_DIR}, output=${OUTPUT_DIR}` });
  res.json({ ok: checks.every((c) => c.ok), checks, vercel: IS_VERCEL, limits: { maxBodyMB: MAX_BODY_MB, maxFiles: IS_VERCEL ? 16 : 30 } });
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
    res.status(err.status || 500).json({ error: err.message, code: err.code || null });
  }
});

app.get('/api/info/:input', async (req, res) => {
  try {
    res.json(await fetchTemplateDetails(parseTemplateId(req.params.input)));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || null });
  }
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
    send({ type: 'error', error: err.message, code: err.code || null, status: err.status || null });
  } finally { res.end(); }
});

// ─── Export Template (NDJSON) ─────────────────────────────────────
app.post('/api/export', upload.array('photos', 20), async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };
  const files = req.files || [];
  const cleanup = () => { for (const f of files) safeUnlink(f.path); };

  try {
    const { templateId, res: resStr, fps: fpsStr, timeout: timeoutStr } = req.body || {};
    if (!templateId) { send({ type: 'error', error: 'templateId wajib diisi' }); cleanup(); res.end(); return; }
    if (!files.length) { send({ type: 'error', error: 'Minimal 1 foto wajib diupload' }); cleanup(); res.end(); return; }

    const flags = { res: parseInt(resStr, 10) || 1080, fps: parseInt(fpsStr, 10) || 0, timeout: Math.max(10, parseInt(timeoutStr, 10) || 180) };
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
    safeUnlink(outPath);

    send({
      type: 'done',
      result: {
        templateId: details.id, title: details.title, engine: details.engine,
        slotsUsed: files.length, bytes: videoBuf.length,
        width: result.width, height: result.height, fps: result.fps,
        fileName: `irgxymods-${details.id}.mp4`,
      },
      video: videoBuf.toString('base64'),
    });
  } catch (err) {
    let hint = null;
    if (err.code === 'PRO_REQUIRED' || err.code === 'CLOUD_LOCKED' || err.cloudUnavailable) {
      hint = 'Cloud render untuk guest tidak aktif. Gunakan tab XML untuk render lokal via FFmpeg.';
    }
    send({ type: 'error', error: err.message, code: err.code || null, hint });
  } finally { cleanup(); res.end(); }
});

// ─── AM XML Parse ─────────────────────────────────────────────────
app.post('/api/amxml/parse', upload.single('xml'), async (req, res) => {
  const file = req.file;
  const cleanup = () => safeUnlink(file?.path);
  if (!file) return res.status(400).json({ error: 'File XML wajib diunggah pada field "xml"' });
  const ext = path.extname(file.originalname).toLowerCase();
  if (!XML_EXTS.has(ext)) { cleanup(); return res.status(400).json({ error: `Format tidak didukung: ${ext}` }); }
  try {
    const parsed = parseAmXmlFile(file.path);
    cleanup();
    res.json({ ok: true, mode: 'xml', ...parsed });
  } catch (err) { cleanup(); res.status(400).json({ error: err.message }); }
});

// ─── AM XML Fetch ─────────────────────────────────────────────────
app.post('/api/amxml/fetch', async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//i.test(String(url).trim())) return res.status(400).json({ error: 'URL http/https wajib diisi' });
  try {
    const logs = [];
    const result = await resolveAmXmlOrTemplate(url, (m) => { logs.push(m); log('amxml/fetch', m); });
    if (result.mode === 'template') return res.json({ ok: true, mode: 'template', templateId: result.templateId, details: result.details, logs });
    return res.json({ ok: true, mode: 'xml', ...result.parsed, logs });
  } catch (err) {
    log('amxml/fetch', `Error: ${err.message}`);
    return res.status(err.status || 502).json({ error: err.message || 'Gagal mengambil XML', hint: err.hint || null, preview: err.preview || null });
  }
});

// ─── AM XML Export to MP4 ─────────────────────────────────────────
app.post('/api/amxml/export', uploadAny.any(), async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };
  const files = req.files || [];
  const cleanup = () => { for (const f of files) safeUnlink(f.path); };

  try {
    const body = req.body || {};
    let xmlText = typeof body.xml === 'string' ? body.xml : '';
    if (!xmlText) {
      const xmlFile = files.find((f) => f.fieldname === 'xmlFile' || f.fieldname === 'xml' || XML_EXTS.has(path.extname(f.originalname || '').toLowerCase()));
      if (xmlFile) xmlText = fs.readFileSync(xmlFile.path, 'utf8');
    }
    if (!xmlText || !xmlText.trim()) throw new Error('Konten XML wajib dikirim (field "xml" atau file xmlFile).');

    send({ type: 'log', msg: 'Memparse XML Alight Motion…' });
    const parsed = parseAmXmlString(xmlText, body.sourceName || 'export.xml');

    const photoFiles = files.filter((f) => IMAGE_EXTS.has(path.extname(f.originalname || '').toLowerCase()) || /^photo_/i.test(f.fieldname) || f.fieldname === 'photos');
    const audioFile = files.find((f) => f.fieldname === 'audio' || AUDIO_EXTS.has(path.extname(f.originalname || '').toLowerCase()) || /^audio\//i.test(f.mimetype || ''));

    const photoMap = new Map();
    for (const f of photoFiles) { const m = /^photo_(\d+)$/i.exec(f.fieldname || ''); if (m) photoMap.set(Number(m[1]), f); }
    if (body.photoIndices) {
      try {
        const indices = JSON.parse(body.photoIndices);
        if (Array.isArray(indices)) {
          const genericFiles = photoFiles.filter((f) => f.fieldname === 'photos');
          indices.forEach((idx, i) => { if (!photoMap.has(Number(idx)) && genericFiles[i]) photoMap.set(Number(idx), genericFiles[i]); });
        }
      } catch {}
    }

    const imageMedia = parsed.media.filter((m) => m.category !== 'audio');
    if (photoMap.size === 0) {
      imageMedia.forEach((m, i) => { const f = photoFiles[i]; if (f) photoMap.set(m.index, f); });
    } else {
      const usedPaths = new Set([...photoMap.values()].map((f) => f.path));
      const remaining = photoFiles.filter((f) => !usedPaths.has(f.path));
      let r = 0;
      for (const m of imageMedia) { if (!photoMap.has(m.index) && remaining[r]) photoMap.set(m.index, remaining[r++]); }
    }
    if (photoMap.size === 0) throw new Error('Minimal 1 foto harus diunggah untuk slot media pada XML.');

    const audioVolume = Number(body.audioVolume);
    const result = await renderAmXmlToVideo({
      parsed, photoMap, audioFile,
      audioVolume: Number.isFinite(audioVolume) ? audioVolume : 1,
      res: parseInt(body.res, 10) || 0,
      fps: parseInt(body.fps, 10) || 0,
      onLog: (msg) => send({ type: 'log', msg }),
    });

    const videoBuf = fs.readFileSync(result.outPath);
    safeUnlink(result.outPath);
    send({
      type: 'done',
      result: { width: result.width, height: result.height, fps: result.fps, durationSec: result.durationSec, bytes: result.bytes, fileName: `irgimods-xml-${Date.now()}.mp4` },
      video: videoBuf.toString('base64'),
    });
  } catch (err) {
    log('amxml/export', `Error: ${err.message}`);
    send({ type: 'error', error: err.message });
  } finally { cleanup(); res.end(); }
});

// ─── Google Drive Proxy ───────────────────────────────────────────
app.post('/api/gdrive/download', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL wajib diisi' });
  try {
    const fileId = extractGoogleDriveFileId(url);
    if (!fileId) return res.status(400).json({ error: 'Link Google Drive tidak valid' });
    const directUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;
    const r = await fetchWithRetry(directUrl, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', accept: '*/*' }, redirect: 'follow' }, { retries: 2, timeoutMs: 90000 });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      const html = await r.text();
      const m = html.match(/https:\/\/drive\.google\.com\/uc\?export=download&confirm=([^"&]+)&id=([a-zA-Z0-9_-]+)/);
      if (m) {
        const r2 = await fetchWithRetry(m[0], { headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'follow' }, { retries: 2, timeoutMs: 90000 });
        if (r2.ok) return streamToClient(r2, res);
      }
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return streamToClient(r, res);
  } catch (err) {
    res.status(502).json({ error: `Download gagal: ${err.message}`, hint: 'Pastikan file di-share publik ("Anyone with link") dan link benar.' });
  }
});

function streamToClient(upstream, res) {
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  const cl = upstream.headers.get('content-length');
  if (cl) res.setHeader('Content-Length', cl);
  const reader = upstream.body.getReader();
  (async () => {
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
      res.end();
    } catch (e) { log('stream', e.message); res.destroy(); }
  })();
}

// ─── Static files ─────────────────────────────────────────────────
app.use(express.static(PUBLIC_DIR));

// ─── Multer / error handler ───────────────────────────────────────
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const map = {
      LIMIT_FILE_SIZE: { status: 413, message: IS_VERCEL ? `File terlalu besar. Di Vercel batas maksimal ${MAX_BODY_MB} MB. Gunakan Google Drive atau kompres foto.` : `File terlalu besar (maks ${MAX_BODY_MB} MB).` },
      LIMIT_FILE_COUNT: { status: 400, message: `Jumlah file melebihi batas (maks ${IS_VERCEL ? 16 : 30})` },
      LIMIT_UNEXPECTED_FILE: { status: 400, message: `Field "${err.field}" tidak dikenali` },
    };
    const m = map[err.code] || { status: 400, message: `Upload error: ${err.message}` };
    return res.status(m.status).json({ error: m.message });
  }
  if (err && /Format tidak didukung/i.test(err.message)) return res.status(400).json({ error: err.message });
  log('error', err.message);
  res.status(500).json({ error: err.message || 'Server error' });
});

// ─── 404 fallback ─────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    error: `Endpoint tidak ditemukan: ${req.method} ${req.originalUrl}`,
    hint: 'Endpoint tersedia: /api/health, /api/diagnose, /api/search, /api/info/:id, /api/create, /api/export, /api/amxml/parse, /api/amxml/fetch, /api/amxml/export, /api/gdrive/download',
  });
});

// ─── Start (lokal) ────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n═══════════════════════════════════════════════════════`);
    console.log(`  irgxymods v6.2 — http://localhost:${PORT}`);
    console.log(`═══════════════════════════════════════════════════════`);
    console.log(`  Node     : ${process.version}`);
    console.log(`  Vercel   : ${IS_VERCEL ? 'ya' : 'tidak'}`);
    console.log(`  Uploads  : ${UPLOAD_DIR}`);
    console.log(`  Outputs  : ${OUTPUT_DIR}`);
    console.log(`  FFmpeg   : ${FFMPEG_PATH}`);
    console.log(`  Max body : ${MAX_BODY_MB} MB`);
    console.log(`═══════════════════════════════════════════════════════\n`);
  });
  process.on('SIGTERM', () => { log('shutdown', 'Menerima SIGTERM, keluar bersih…'); process.exit(0); });
}

module.exports = app;