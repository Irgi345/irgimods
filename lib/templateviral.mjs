// lib/templateviral.mjs
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const BASE = 'https://templateviral.web.id';
const INFO = Buffer.from('TemplateViral private JSON v2');

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'accept-language': 'id-ID,id;q=0.9,en;q=0.8',
  referer: `${BASE}/`,
  origin: BASE,
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
};

const BROWSER_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'id-ID,id;q=0.9,en;q=0.8',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
};

const APP_NAMES = { 'alight-motion': 'Alight Motion', capcut: 'CapCut' };
const ENGINE_NAMES = { am: 'Alight Motion', capcut: 'CapCut' };
const FOUND_NAMES = {
  caption: 'Video caption',
  comments: 'Comments',
  replies: 'Comment replies',
  bio: 'Profile bio',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fail = (code, message, extra = {}) => {
  throw Object.assign(new Error(message), { code, ...extra });
};

const clean = (value) => {
  if (Array.isArray(value)) return value.map(clean).filter((item) => item !== undefined);
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) {
    return value === null ? undefined : value;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const cleaned = clean(item);
    if (cleaned !== undefined && !(Array.isArray(cleaned) && !cleaned.length)) {
      out[key] = cleaned;
    }
  }
  return out;
};

// ─── Ekstraksi URL & ID Alight Motion ──────────────────────────────────────────

const isAlightMotionUrl = (value) => {
  const raw = String(value ?? '').trim();
  return /^https?:\/\/(?:[^/]*\.)?(?:alightcreative\.com|alight\.link|alightmotion\.com)/i.test(raw);
};

const isXmlUrl = (value) => {
  const raw = String(value ?? '').trim();
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (/\.xml$/i.test(u.pathname)) return true;
    if (/(?:drive\.google\.com|dropbox\.com|githubusercontent\.com|raw\.githubusercontent\.com)/i.test(u.hostname)) {
      return /xml|file\/d\//i.test(raw);
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * Mengekstrak token share dari URL Alight Motion:
 * - https://alightcreative.com/am/share/u/<token>
 * - https://alightcreative.com/am/share/<token>
 * - https://alight.link/<token>
 */
function extractTokenFromAlightUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  let m = raw.match(/\/am\/share\/u\/([A-Za-z0-9_-]+)/i);
  if (m && m[1]) return m[1];

  m = raw.match(/\/am\/share\/([A-Za-z0-9_-]+)/i);
  if (m && m[1]) return m[1];

  m = raw.match(/alight\.link\/([A-Za-z0-9_-]+)/i);
  if (m && m[1]) return m[1];

  return null;
}

const isNumericId = (value) => /^\d+$/.test(String(value ?? '').trim());

/**
 * idOf mendukung:
 * 1. ID numerik murni (TemplateViral / CapCut)
 * 2. URL templateviral.web.id/t/<id> atau /api/t/<id>
 * 3. URL share Alight Motion (alightcreative.com / alight.link) -> token
 * 4. Token alfanumerik (6-64 karakter)
 */
const idOf = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) fail('INVALID_ID', 'Template or package id is empty');

  // 1) ID numerik murni
  if (/^\d+$/.test(raw)) return raw;

  // 2) URL penuh
  if (/^https?:\/\//i.test(raw)) {
    // URL templateviral.web.id/t/<id>
    try {
      const u = new URL(raw);
      if (/(?:^|\.)templateviral\.web\.id$/i.test(u.hostname)) {
        const m = u.pathname.match(/\/(?:t|packages|api\/t|api\/packages)\/(\d+)/i);
        if (m && m[1]) return m[1];
      }
    } catch {}

    // URL Alight Motion share
    const amToken = extractTokenFromAlightUrl(raw);
    if (amToken) return amToken;

    fail('INVALID_ID', `URL template tidak dikenali: ${raw}`);
  }

  // 3) Token alfanumerik (termasuk token share Alight Motion)
  if (/^[A-Za-z0-9_-]{6,64}$/.test(raw)) return raw;

  fail('INVALID_ID', `Template or package id must be numeric or a valid Alight Motion URL/token: ${raw}`);
};

// ─── HPKE / ECDH Encryption Layer untuk API TemplateViral v2 ──────────────────

const jar = new Map();
const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

const storeCookies = (response) => {
  for (const cookie of response.headers.getSetCookie?.() || []) {
    const pair = cookie.split(';')[0];
    const at = pair.indexOf('=');
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1));
  }
};

const pair = (number) => Buffer.from([(number >> 8) & 255, number & 255]);
const KEM_SUITE = Buffer.concat([Buffer.from('KEM'), pair(16)]);
const HPKE_SUITE = Buffer.concat([Buffer.from('HPKE'), pair(16), pair(1), pair(2)]);

const extract = (salt, input) =>
  crypto.createHmac('sha256', salt.length ? salt : Buffer.alloc(32)).update(input).digest();

const expand = (key, info, length) => {
  let out = Buffer.alloc(0);
  let block = Buffer.alloc(0);
  for (let counter = 1; out.length < length; counter += 1) {
    block = crypto
      .createHmac('sha256', key)
      .update(Buffer.concat([block, info, Buffer.from([counter])]))
      .digest();
    out = Buffer.concat([out, block]);
  }
  return out.subarray(0, length);
};

const labeledExtract = (suite, salt, label, input) =>
  extract(salt, Buffer.concat([Buffer.from('HPKE-v1'), suite, Buffer.from(label), input]));

const labeledExpand = (suite, key, label, info, length) =>
  expand(
    key,
    Buffer.concat([pair(length), Buffer.from('HPKE-v1'), suite, Buffer.from(label), info]),
    length
  );

const schedule = (shared) => {
  const context = Buffer.concat([
    Buffer.from([0]),
    labeledExtract(HPKE_SUITE, Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0)),
    labeledExtract(HPKE_SUITE, Buffer.alloc(0), 'info_hash', INFO),
  ]);
  const secret = labeledExtract(HPKE_SUITE, shared, 'secret', Buffer.alloc(0));
  return {
    key: labeledExpand(HPKE_SUITE, secret, 'key', context, 32),
    nonce: labeledExpand(HPKE_SUITE, secret, 'base_nonce', context, 12),
  };
};

const sharedSecret = (dh, enc, recipient) => {
  const early = labeledExtract(KEM_SUITE, Buffer.alloc(0), 'eae_prk', dh);
  return labeledExpand(KEM_SUITE, early, 'shared_secret', Buffer.concat([enc, recipient]), 32);
};

const reply = crypto.createECDH('prime256v1');
reply.generateKeys();
const replyPublic = reply.getPublicKey();
const replyId = `${replyPublic.subarray(1, 33).toString('base64url')}.${replyPublic
  .subarray(33, 65)
  .toString('base64url')}`;

let serverKeyId = '';
let serverPublic = null;

const setServerKey = (id) => {
  if (!id || id === serverKeyId) return;
  try {
    const [x, y] = String(id).split('.');
    if (!x || !y) return;
    const xBuf = Buffer.from(x, 'base64url');
    const yBuf = Buffer.from(y, 'base64url');
    if (xBuf.length !== 32 || yBuf.length !== 32) return;
    serverKeyId = String(id);
    serverPublic = Buffer.concat([Buffer.from([4]), xBuf, yBuf]);
  } catch {}
};

const fetchServerKey = async (force = false) => {
  if (serverPublic && !force) return;
  const response = await fetch(`${BASE}/api/watermark/key`, {
    headers: { ...HEADERS, 'x-tv-proto': '2', cookie: cookieHeader() },
    signal: AbortSignal.timeout(30000),
  });
  storeCookies(response);
  const text = (await response.text()).trim();
  if (!response.ok || !text.includes('.')) {
    fail('KEY_ERROR', `TemplateViral server key request failed (HTTP ${response.status})`);
  }
  setServerKey(text);
  if (!serverPublic) fail('KEY_ERROR', 'TemplateViral server key format invalid');
};

const seal = (aad, plain) => {
  if (!serverPublic) fail('KEY_ERROR', 'Server public key not available');
  const ephemeral = crypto.createECDH('prime256v1');
  ephemeral.generateKeys();
  const enc = ephemeral.getPublicKey();
  const { key, nonce } = schedule(
    sharedSecret(ephemeral.computeSecret(serverPublic), enc, serverPublic)
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([enc, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
};

const open = (aad, body) => {
  if (!Buffer.isBuffer(body) || body.length < 82) {
    fail('DECRYPT_ERROR', 'Encrypted response too short');
  }
  const enc = body.subarray(0, 65);
  const sealed = body.subarray(65);
  let shared;
  try {
    shared = reply.computeSecret(enc);
  } catch {
    fail('DECRYPT_ERROR', 'Invalid server ephemeral public key');
  }
  const { key, nonce } = schedule(sharedSecret(shared, enc, replyPublic));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]);
  } catch {
    fail('DECRYPT_ERROR', 'TemplateViral encrypted response could not be opened');
  }
};

const gunzipIfNeeded = (buf) =>
  buf.length >= 2 && buf[0] === 31 && buf[1] === 139 ? zlib.gunzipSync(buf) : buf;

const codeForStatus = (status, message) => {
  if (status === 404) return 'NOT_FOUND';
  if (/pro required|requires pro/i.test(String(message || ''))) return 'PRO_REQUIRED';
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 400) return 'INVALID_INPUT';
  if (status === 413) return 'FILE_TOO_LARGE';
  if (status === 429) return 'RATE_LIMITED';
  return 'API_ERROR';
};

const api = async (path, body = null, attempt = 0) => {
  const method = body === null ? 'GET' : 'POST';
  const requestId = crypto.randomUUID();
  const aadText = [requestId, method, path, replyId].join('|');
  const headers = {
    ...HEADERS,
    'x-tv-proto': '2',
    'x-tv-reply': replyId,
    'x-tv-request': requestId,
    'x-tv-compress': 'gzip',
    cookie: cookieHeader(),
  };

  let payload = null;
  if (body !== null) {
    try {
      await fetchServerKey(attempt > 0);
    } catch (err) {
      if (attempt < 1) {
        await sleep(350);
        await fetchServerKey(true);
      } else {
        throw err;
      }
    }
    headers['x-tv-key'] = serverKeyId;
    headers['content-type'] = 'application/octet-stream';
    payload = seal(Buffer.from(aadText), Buffer.from(JSON.stringify(body)));
  }

  let response;
  try {
    response = await fetch(BASE + path, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    if (attempt < 2) {
      await sleep(450 * (attempt + 1));
      try {
        await fetchServerKey(true);
      } catch {}
      return api(path, body, attempt + 1);
    }
    fail('NETWORK_ERROR', `TemplateViral request failed: ${error.message}`);
  }

  storeCookies(response);
  setServerKey(response.headers.get('x-tv-key'));
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

  if ((response.status === 409 || response.status === 403) && attempt < 2) {
    await fetchServerKey(true).catch(() => {});
    return api(path, body, attempt + 1);
  }

  if (type === 'application/octet-stream' && bytes.length >= 82) {
    let plain;
    try {
      plain = open(Buffer.from(`${aadText}|${response.status}`), bytes);
    } catch {
      let msg = `TemplateViral HTTP ${response.status}`;
      try {
        const j = JSON.parse(bytes.toString());
        msg = j.error || j.message || msg;
      } catch {}
      if (response.ok) {
        try {
          return JSON.parse(bytes.toString());
        } catch {
          return {};
        }
      }
      fail(codeForStatus(response.status, msg), msg, { status: response.status });
    }
    const decompressed = gunzipIfNeeded(plain);
    let data;
    try {
      data = JSON.parse(decompressed.toString());
    } catch {
      fail('API_ERROR', 'TemplateViral returned invalid JSON after decryption');
    }
    if (!response.ok) {
      const message = data?.error || data?.message || `TemplateViral HTTP ${response.status}`;
      fail(codeForStatus(response.status, message), message, { status: response.status, data });
    }
    return data;
  }

  let parsed = null;
  if (bytes.length) {
    try {
      parsed = JSON.parse(bytes.toString());
    } catch {}
  }
  if (parsed && typeof parsed === 'object') {
    if (!response.ok) {
      const message = parsed.error || parsed.message || `TemplateViral HTTP ${response.status}`;
      fail(codeForStatus(response.status, message), message, {
        status: response.status,
        data: parsed,
      });
    }
    return parsed;
  }
  if (!response.ok) {
    fail(codeForStatus(response.status, ''), `TemplateViral HTTP ${response.status}`, {
      status: response.status,
    });
  }
  if (response.status === 204) return {};
  fail(
    'API_ERROR',
    `Unexpected response from TemplateViral (HTTP ${response.status}, type=${type || 'empty'})`
  );
};

const apiBinary = async (
  path,
  { method = 'GET', body = null, headers: extra = {} } = {},
  attempt = 0
) => {
  const requestId = crypto.randomUUID();
  const aadText = [requestId, method, path, replyId].join('|');
  const headers = {
    ...HEADERS,
    'x-tv-proto': '2',
    'x-tv-reply': replyId,
    'x-tv-request': requestId,
    'x-tv-compress': 'gzip',
    cookie: cookieHeader(),
    ...extra,
  };

  let payload = null;
  if (body !== null) {
    try {
      await fetchServerKey(attempt > 0);
    } catch (err) {
      if (attempt < 1) {
        await sleep(350);
        await fetchServerKey(true);
      } else {
        throw err;
      }
    }
    headers['x-tv-key'] = serverKeyId;
    headers['content-type'] = 'application/octet-stream';
    const plaintext = Buffer.isBuffer(body) ? body : Buffer.from(body);
    payload = seal(Buffer.from(aadText), plaintext);
  }

  let response;
  try {
    response = await fetch(BASE + path, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(180000),
    });
  } catch (error) {
    if (attempt < 2) {
      await sleep(450 * (attempt + 1));
      try {
        await fetchServerKey(true);
      } catch {}
      return apiBinary(path, { method, body, headers: extra }, attempt + 1);
    }
    fail('NETWORK_ERROR', `TemplateViral request failed: ${error.message}`);
  }

  storeCookies(response);
  setServerKey(response.headers.get('x-tv-key'));
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

  if ((response.status === 409 || response.status === 403) && attempt < 2) {
    await fetchServerKey(true).catch(() => {});
    return apiBinary(path, { method, body, headers: extra }, attempt + 1);
  }

  if (type === 'application/octet-stream' && bytes.length >= 82) {
    let plain;
    try {
      plain = open(Buffer.from(`${aadText}|${response.status}`), bytes);
    } catch {
      if (response.ok) return bytes;
      fail('DECRYPT_ERROR', 'Encrypted binary response could not be opened');
    }
    if (!response.ok) {
      let message = `TemplateViral HTTP ${response.status}`;
      try {
        const j = JSON.parse(gunzipIfNeeded(plain).toString());
        message = j.error || message;
      } catch {}
      fail(codeForStatus(response.status, message), message, { status: response.status });
    }
    return gunzipIfNeeded(plain);
  }

  if (!response.ok) {
    let message = `TemplateViral HTTP ${response.status}`;
    try {
      const j = JSON.parse(bytes.toString());
      message = j.error || message;
    } catch {}
    fail(codeForStatus(response.status, message), message, { status: response.status });
  }
  return bytes;
};

const query = (params) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

// ─── Parser & Resolver Langsung Alight Motion (Share Link / XML) ───────────────

const decodeHtmlEntities = (str) =>
  String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x2F;/gi, '/');

const extractXmlUrlFromHtml = (html, baseUrl = 'https://alightcreative.com') => {
  const text = String(html || '');
  const patterns = [
    /https?:\/\/[^"'<>\s]+\.xml(?:\?[^"'<>\s]*)?/i,
    /https?:\/\/[^"'<>\s]*alightcreative\.com\/am\/xml\/[^"'<>\s]+/i,
    /https?:\/\/[^"'<>\s]*amxml[^"'<>\s]*/i,
    /["'](\/am\/[^"']*\.xml[^"']*)["']/i,
    /["'](\/api\/[^"']*xml[^"']*)["']/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const candidate = m[1] || m[0];
      if (/^https?:\/\//i.test(candidate)) return decodeHtmlEntities(candidate);
      try {
        return new URL(candidate, baseUrl).toString();
      } catch {}
    }
  }
  return null;
};

const extractEmbeddedXmlFromHtml = (html) => {
  const text = String(html || '');
  // Cari blok XML Alight Motion (<xml ...> atau <?xml ...?>)
  const xmlTagMatch = text.match(/(<\?xml[\s\S]*?\?>\s*<[\s\S]*?<\/[^>]+>)/i);
  if (xmlTagMatch && /<[\w:-]+\s+/.test(xmlTagMatch[1])) {
    const candidate = decodeHtmlEntities(xmlTagMatch[1]).trim();
    if (candidate.length > 100 && /scene|project|slot|composition|alight/i.test(candidate)) {
      return candidate;
    }
  }
  const amTagMatch = text.match(/(<am[\s\S]*?<\/am>|<scene[\s\S]*?<\/scene>)/i);
  if (amTagMatch) {
    return decodeHtmlEntities(amTagMatch[1]).trim();
  }
  return null;
};

const parseAlightXmlMeta = (xmlText) => {
  const xml = String(xmlText || '');
  const titleMatch =
    xml.match(/<title[^>]*>([^<]+)<\/title>/i) ||
    xml.match(/name="([^"]+)"/i);
  const widthMatch =
    xml.match(/width="(\d+)"/i) ||
    xml.match(/canvasWidth="(\d+)"/i) ||
    xml.match(/<width[^>]*>(\d+)<\/width>/i);
  const heightMatch =
    xml.match(/height="(\d+)"/i) ||
    xml.match(/canvasHeight="(\d+)"/i) ||
    xml.match(/<height[^>]*>(\d+)<\/height>/i);
  const fpsMatch = xml.match(/fps="(\d+)"/i) || xml.match(/<fps[^>]*>(\d+)<\/fps>/i);
  const durationMatch =
    xml.match(/duration="(\d+)"/i) ||
    xml.match(/durationUs="(\d+)"/i) ||
    xml.match(/<duration[^>]*>(\d+)<\/duration>/i);

  let width = widthMatch ? Number(widthMatch[1]) : 1080;
  let height = heightMatch ? Number(heightMatch[1]) : 1920;
  if (!widthMatch && !heightMatch) {
    width = 1080;
    height = 1920;
  }
  const fps = fpsMatch ? Number(fpsMatch[1]) : 30;
  let durationSeconds = 0;
  if (durationMatch) {
    const val = Number(durationMatch[1]);
    durationSeconds = val > 10000 ? val / 1000000 : val > 1000 ? val / 1000 : val;
  }

  // Ekstrak slot foto/video
  const slots = [];
  const slotRegex = /<(?:slot|media|image|video|photo)[^>]*>/gi;
  let slotMatch;
  let idx = 0;
  while ((slotMatch = slotRegex.exec(xml)) !== null) {
    idx += 1;
    const tag = slotMatch[0];
    const typeAttr = (tag.match(/type="([^"]+)"/i) || [])[1] || '';
    const isVideo = /video/i.test(typeAttr) || /<video/i.test(tag);
    const w = Number((tag.match(/width="(\d+)"/i) || [])[1] || width);
    const h = Number((tag.match(/height="(\d+)"/i) || [])[1] || height);
    const startUs = Number((tag.match(/start_us="(\d+)"/i) || tag.match(/start="(\d+)"/i) || [])[1] || 0);
    const durUs = Number((tag.match(/duration_us="(\d+)"/i) || tag.match(/duration="(\d+)"/i) || [])[1] || 0);
    slots.push({
      key: (tag.match(/key="([^"]+)"/i) || tag.match(/id="([^"]+)"/i) || [])[1] || `slot-${idx}`,
      type: isVideo ? 'video' : 'image',
      typeName: isVideo ? 'Video' : 'Photo',
      width: w,
      height: h,
      startSeconds: startUs ? startUs / 1000000 : undefined,
      durationSeconds: durUs ? durUs / 1000000 : undefined,
      usesTemplateDefault: false,
      missingDefaultMedia: false,
      materialCount: 1,
    });
  }

  // Fallback jika XML tidak memiliki tag slot eksplisit namun ada placeholder gambar/video
  if (!slots.length) {
    const imgCount = (xml.match(/<image\b|<photo\b|<img\b/gi) || []).length;
    const vidCount = (xml.match(/<video\b/gi) || []).length;
    const total = Math.max(imgCount + vidCount, 1);
    for (let i = 1; i <= total; i += 1) {
      slots.push({
        key: `slot-${i}`,
        type: i <= imgCount ? 'image' : 'video',
        typeName: i <= imgCount ? 'Photo' : 'Video',
        width,
        height,
        usesTemplateDefault: false,
        missingDefaultMedia: false,
        materialCount: 1,
      });
    }
  }

  // Ekstrak teks
  const texts = [];
  const textRegex = /<(?:text|string)[^>]*>([^<]*)<\/(?:text|string)>/gi;
  let textMatch;
  let tIdx = 0;
  while ((textMatch = textRegex.exec(xml)) !== null) {
    const content = decodeHtmlEntities(textMatch[1]).trim();
    if (!content) continue;
    tIdx += 1;
    texts.push({
      key: `text-${tIdx}`,
      text: content,
      fontName: undefined,
      startSeconds: undefined,
      align: undefined,
      hasStroke: false,
    });
  }

  return {
    title: titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() : 'Alight Motion Template',
    width,
    height,
    ratio: `${width}:${height}`,
    fps,
    durationSeconds,
    slots,
    texts,
  };
};

const fetchWithRedirects = async (url, maxRedirects = 5) => {
  let currentUrl = String(url || '').trim();
  for (let i = 0; i <= maxRedirects; i += 1) {
    const res = await fetch(currentUrl, {
      headers: BROWSER_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(45000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) return { res, finalUrl: currentUrl };
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  return { res: null, finalUrl: currentUrl };
};

const resolveAlightMotionDirect = async (inputUrl) => {
  const raw = String(inputUrl || '').trim();
  if (!raw) fail('INVALID_INPUT', 'URL Alight Motion tidak boleh kosong');

  const token = extractTokenFromAlightUrl(raw) || idOf(raw);

  // Jika input berupa URL XML langsung
  if (isXmlUrl(raw)) {
    const xmlRes = await fetch(raw, {
      headers: { ...BROWSER_HEADERS, accept: 'application/xml,text/xml,*/*' },
      signal: AbortSignal.timeout(45000),
    });
    if (!xmlRes.ok) {
      fail('NOT_FOUND', `Gagal mengambil XML dari URL (HTTP ${xmlRes.status})`, {
        status: xmlRes.status,
      });
    }
    const xmlText = await xmlRes.text();
    if (!/<[\w:-]+/.test(xmlText)) {
      fail('INVALID_XML', 'URL tidak mengembalikan konten XML yang valid');
    }
    const meta = parseAlightXmlMeta(xmlText);
    return {
      ...meta,
      token,
      sourceUrl: raw,
      xmlUrl: raw,
      xml: xmlText,
      app: 'alight-motion',
      appName: 'Alight Motion',
    };
  }

  // Fetch halaman share Alight Motion / alight.link
  const { res, finalUrl } = await fetchWithRedirects(raw);
  if (!res || !res.ok) {
    const status = res ? res.status : 502;
    fail(
      status === 404 ? 'NOT_FOUND' : 'API_ERROR',
      `Gagal membuka tautan Alight Motion (HTTP ${status})`,
      { status }
    );
  }

  const html = await res.text();
  let xmlText = extractEmbeddedXmlFromHtml(html);
  let xmlUrl = extractXmlUrlFromHtml(html, finalUrl);

  // Jika XML belum ada di HTML tetapi ada xmlUrl, unduh XML-nya
  if (!xmlText && xmlUrl) {
    try {
      const xmlRes = await fetch(xmlUrl, {
        headers: {
          ...BROWSER_HEADERS,
          referer: finalUrl,
          accept: 'application/xml,text/xml,*/*',
        },
        signal: AbortSignal.timeout(45000),
      });
      if (xmlRes.ok) {
        xmlText = await xmlRes.text();
      }
    } catch {}
  }

  // Coba endpoint API internal Alight Motion jika token tersedia
  if (!xmlText && token) {
    const candidateApis = [
      `https://alightcreative.com/am/api/share/u/${encodeURIComponent(token)}`,
      `https://alightcreative.com/api/am/share/${encodeURIComponent(token)}`,
    ];
    for (const apiUrl of candidateApis) {
      try {
        const r = await fetch(apiUrl, {
          headers: {
            ...BROWSER_HEADERS,
            accept: 'application/json,text/plain,*/*',
            referer: finalUrl,
          },
          signal: AbortSignal.timeout(20000),
        });
        if (r.ok) {
          const text = await r.text();
          if (/<[\w:-]+/.test(text) && text.length > 100) {
            xmlText = text;
            break;
          }
          try {
            const j = JSON.parse(text);
            const maybeXml = j.xml || j.data?.xml || j.project?.xml || j.content;
            if (typeof maybeXml === 'string' && maybeXml.length > 50) {
              xmlText = maybeXml;
              break;
            }
            if (j.url && /\.xml/i.test(j.url)) {
              xmlUrl = j.url;
              const xr = await fetch(j.url, { headers: BROWSER_HEADERS });
              if (xr.ok) {
                xmlText = await xr.text();
                break;
              }
            }
          } catch {}
        }
      } catch {}
    }
  }

  // Ekstrak metadata dari OpenGraph / title HTML
  const ogTitleMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const ogImageMatch =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);

  const parsedMeta = xmlText
    ? parseAlightXmlMeta(xmlText)
    : {
        title: ogTitleMatch ? decodeHtmlEntities(ogTitleMatch[1]).trim() : `Template AM ${token}`,
        width: 1080,
        height: 1920,
        ratio: '9:16',
        fps: 30,
        durationSeconds: 0,
        slots: [
          {
            key: 'slot-1',
            type: 'image',
            typeName: 'Photo',
            width: 1080,
            height: 1920,
            usesTemplateDefault: false,
            missingDefaultMedia: false,
            materialCount: 1,
          },
        ],
        texts: [],
      };

  return clean({
    ...parsedMeta,
    token,
    sourceUrl: finalUrl,
    originalUrl: raw,
    xmlUrl: xmlUrl || undefined,
    xml: xmlText || undefined,
    hasXml: Boolean(xmlText),
    coverUrl: ogImageMatch ? decodeHtmlEntities(ogImageMatch[1]) : undefined,
    app: 'alight-motion',
    appName: 'Alight Motion',
  });
};

// ─── TemplateViral Standard Mappers & Functions ────────────────────────────────

const templateOf = (item) =>
  clean({
    id: String(item.id),
    title: item.title,
    app: item.app,
    appName: APP_NAMES[item.app] || item.app,
    tier: item.tier,
    tierName: item.tier === 'free' ? 'Free' : item.tier,
    aiGenerated: Boolean(item.ai),
    ratio: item.ratio,
    width: item.width,
    height: item.height,
    durationSeconds: item.duration_s,
    photoSlots: item.slots,
    hasPreview: Boolean(item.preview),
    coverUrl: `${BASE}/api/t/${item.id}/cover.webp`,
    previewUrl: item.preview
      ? `${BASE}/api/t/${item.id}/preview.mp4${
          item.preview_v ? `?v=${encodeURIComponent(item.preview_v)}` : ''
        }`
      : undefined,
    pageUrl: `${BASE}/t/${item.id}`,
    packageId: item.package_id ? String(item.package_id) : undefined,
    projects: item.projects?.map((project) => ({
      id: String(project.id),
      title: project.title,
      ratio: project.ratio,
      pageUrl: `${BASE}/t/${project.id}`,
    })),
  });

const listTemplates = async ({
  kind = 'all',
  app,
  ratio,
  slots,
  query: search,
  seed,
  offset,
  limit = 24,
  mine,
  hide,
} = {}) => {
  const mineStr = Array.isArray(mine) ? [...new Set(mine)].join(',') : mine;
  const hideStr = Array.isArray(hide) ? [...new Set(hide)].join(',') : hide;
  const path = `/api/templates${query({
    kind,
    app,
    ratio,
    slots,
    q: search,
    seed,
    offset,
    limit: Math.min(Math.max(Number(limit) || 24, 1), 60),
    mine: mineStr,
    hide: hideStr,
    _tv: 2,
  })}`;
  const data = await api(path);
  return clean({
    kind,
    search,
    app,
    appName: APP_NAMES[app],
    ratio,
    slots,
    items: (data.items || []).map(templateOf),
    nextOffset: data.next,
    unreviewedCount: data.counts?.unreviewed,
    counts: data.counts,
  });
};

const searchTemplates = async (search, options = {}) => {
  const text = String(search || '').trim();
  if (!text) fail('INVALID_INPUT', 'Search query is required');
  return listTemplates({ ...options, query: text.slice(0, 80) });
};

const templateDetail = async (idOrUrl) => {
  const raw = String(idOrUrl ?? '').trim();
  if (!raw) fail('INVALID_INPUT', 'ID atau URL template wajib diisi');

  // 1) Jika URL Alight Motion langsung atau URL XML -> resolve lokal tanpa 404
  if (isAlightMotionUrl(raw) || isXmlUrl(raw)) {
    const am = await resolveAlightMotionDirect(raw);
    return clean({
      id: am.token,
      title: am.title,
      app: 'alight-motion',
      appName: 'Alight Motion',
      tier: 'free',
      tierName: 'Free',
      aiGenerated: false,
      ratio: am.ratio,
      width: am.width,
      height: am.height,
      durationSeconds: am.durationSeconds,
      photoSlots: am.slots.length,
      hasPreview: Boolean(am.coverUrl),
      coverUrl: am.coverUrl,
      previewUrl: undefined,
      pageUrl: am.sourceUrl,
      packageId: undefined,
      customCover: false,
      tiktokUsername: undefined,
      author: 'Alight Motion',
      songs: [],
      slots: am.slots,
      texts: am.texts,
      xml: am.xml,
      xmlUrl: am.xmlUrl,
      sourceUrl: am.sourceUrl,
      hasXml: am.hasXml,
      related: [],
    });
  }

  // 2) ID numerik atau URL TemplateViral
  const id = idOf(raw);
  if (!isNumericId(id)) {
    // Token alfanumerik murni -> coba resolve sebagai Alight Motion share token
    const am = await resolveAlightMotionDirect(raw);
    return clean({
      id: am.token,
      title: am.title,
      app: 'alight-motion',
      appName: 'Alight Motion',
      tier: 'free',
      tierName: 'Free',
      aiGenerated: false,
      ratio: am.ratio,
      width: am.width,
      height: am.height,
      durationSeconds: am.durationSeconds,
      photoSlots: am.slots.length,
      hasPreview: Boolean(am.coverUrl),
      coverUrl: am.coverUrl,
      previewUrl: undefined,
      pageUrl: am.sourceUrl,
      packageId: undefined,
      customCover: false,
      tiktokUsername: undefined,
      author: 'Alight Motion',
      songs: [],
      slots: am.slots,
      texts: am.texts,
      xml: am.xml,
      xmlUrl: am.xmlUrl,
      sourceUrl: am.sourceUrl,
      hasXml: am.hasXml,
      related: [],
    });
  }

  const data = await api(`/api/t/${id}`);
  return clean({
    ...templateOf(data),
    customCover: Boolean(data.custom_cover),
    tiktokUsername: data.tiktokUsername,
    author: data.author,
    songs: data.songs,
    related: (data.related || []).map(templateOf),
  });
};

const packageDetail = async (id) => templateOf(await api(`/api/packages/${idOf(id)}`));

const slotOf = (slot) =>
  clean({
    key: slot.key,
    type: slot.type,
    typeName: slot.type === 'video' ? 'Video' : 'Photo',
    width: slot.width,
    height: slot.height,
    startSeconds: slot.start_us === undefined ? undefined : slot.start_us / 1000000,
    durationSeconds: slot.duration_us === undefined ? undefined : slot.duration_us / 1000000,
    usesTemplateDefault: Boolean(slot.default),
    missingDefaultMedia: Boolean(slot.missing),
    materialCount: slot.materials?.length,
  });

const textOf = (text) =>
  clean({
    key: text.key,
    text: text.text,
    fontName: text.font_name,
    startSeconds: text.start_us === undefined ? undefined : text.start_us / 1000000,
    align: text.align,
    hasStroke: text.has_stroke === undefined ? undefined : Boolean(text.has_stroke),
  });

const templateJob = async (idOrUrl) => {
  const raw = String(idOrUrl ?? '').trim();
  if (!raw) fail('INVALID_INPUT', 'ID atau URL template wajib diisi');

  if (isAlightMotionUrl(raw) || isXmlUrl(raw)) {
    const am = await resolveAlightMotionDirect(raw);
    return clean({
      templateId: am.token,
      title: am.title,
      engine: 'am',
      engineName: 'Alight Motion',
      tier: 'free',
      status: 'ready',
      width: am.width,
      height: am.height,
      fps: am.fps,
      durationSeconds: am.durationSeconds,
      tiktokUsername: undefined,
      slotCount: am.slots.length,
      textCount: am.texts.length,
      slots: am.slots.map(slotOf),
      texts: am.texts.map(textOf),
      xml: am.xml,
      xmlUrl: am.xmlUrl,
      sourceUrl: am.sourceUrl,
      fillMode: 'local-browser',
      fillNote:
        'Template Alight Motion siap diproses di browser. Isi setiap slot dengan foto/video lokal lalu ekspor video.',
    });
  }

  const templateId = idOf(raw);
  if (!isNumericId(templateId)) {
    const am = await resolveAlightMotionDirect(raw);
    return clean({
      templateId: am.token,
      title: am.title,
      engine: 'am',
      engineName: 'Alight Motion',
      tier: 'free',
      status: 'ready',
      width: am.width,
      height: am.height,
      fps: am.fps,
      durationSeconds: am.durationSeconds,
      tiktokUsername: undefined,
      slotCount: am.slots.length,
      textCount: am.texts.length,
      slots: am.slots.map(slotOf),
      texts: am.texts.map(textOf),
      xml: am.xml,
      xmlUrl: am.xmlUrl,
      sourceUrl: am.sourceUrl,
      fillMode: 'local-browser',
      fillNote:
        'Template Alight Motion siap diproses di browser. Isi setiap slot dengan foto/video lokal lalu ekspor video.',
    });
  }

  const data = await api(`/api/t/${templateId}/job`);
  const engine = data.engine || 'capcut';
  return clean({
    templateId,
    title: data.meta?.title,
    engine,
    engineName: ENGINE_NAMES[engine] || engine,
    tier: data.tier,
    status: data.status,
    width: data.meta?.width,
    height: data.meta?.height,
    fps: data.meta?.fps,
    durationSeconds: data.meta?.duration_s,
    tiktokUsername: data.tiktokUsername,
    slotCount: (data.slots || []).length,
    textCount: (data.texts || []).length,
    slots: (data.slots || []).map(slotOf),
    texts: (data.texts || []).map(textOf),
    fillMode: 'local-browser',
    fillNote:
      'Fill each slot with a local photo or video in the browser; unfilled slots keep the template default media except missing-video slots. Nothing is uploaded for a device export.',
  });
};

const presetOf = (preset) =>
  clean({
    app: preset.app,
    appName: APP_NAMES[preset.app] || preset.app,
    id: preset.id,
    title: preset.title,
    link: preset.link,
    foundIn: preset.found_in,
    foundInName: FOUND_NAMES[preset.found_in] || preset.label || preset.found_in,
    label: preset.label,
    obfuscated: Boolean(preset.obfuscated),
    communitySource: Boolean(preset.community_source),
    awaitingReview: Boolean(preset.awaiting_review),
    existingTemplate: preset.existing_template
      ? templateOf(preset.existing_template)
      : undefined,
  });

const resolveLink = async (url) => {
  const link = String(url || '').trim();
  if (!/^https?:\/\//i.test(link)) {
    fail('INVALID_INPUT', 'Link URL tidak valid (harus diawali http:// atau https://)');
  }

  // Jika link berupa URL Alight Motion atau XML langsung -> resolve langsung
  if (isAlightMotionUrl(link) || isXmlUrl(link)) {
    const am = await resolveAlightMotionDirect(link);
    const queueKey = crypto.randomUUID().replaceAll('-', '');
    return clean({
      queueKey,
      post: {
        platform: 'alight-motion',
        id: am.token,
        url: am.sourceUrl,
        author: 'Alight Motion',
        title: am.title,
        coverUrl: am.coverUrl,
        durationSeconds: am.durationSeconds,
      },
      presets: [
        {
          app: 'alight-motion',
          appName: 'Alight Motion',
          id: am.token,
          title: am.title,
          link: am.sourceUrl,
          foundIn: 'caption',
          foundInName: 'Alight Motion Share',
          label: 'Alight Motion',
          obfuscated: false,
          communitySource: false,
          awaitingReview: false,
        },
      ],
      presetCount: 1,
      externalLinks: [am.sourceUrl],
      alightMotion: am,
      xml: am.xml,
      xmlUrl: am.xmlUrl,
      scanned: {
        caption: true,
        comments: false,
        replies: false,
        bio: false,
        chainedYoutube: false,
      },
    });
  }

  const queueKey = crypto.randomUUID().replaceAll('-', '');
  const data = await api('/api/resolve-link', { url: link, key: queueKey });
  return clean({
    queueKey,
    post: data.post
      ? {
          platform: data.post.platform,
          id: data.post.id,
          url: data.post.url,
          author: data.post.author,
          title: data.post.title,
          coverUrl: data.post.cover?.split('?')[0],
          durationSeconds: data.post.duration_s,
        }
      : undefined,
    presets: (data.presets || []).map(presetOf),
    presetCount: (data.presets || []).length,
    externalLinks: data.external_links,
    scanned: data.scanned
      ? {
          caption: Boolean(data.scanned.caption),
          comments: Boolean(data.scanned.comments),
          replies: Boolean(data.scanned.replies),
          bio: Boolean(data.scanned.bio),
          chainedYoutube: data.scanned.chained_youtube,
        }
      : undefined,
  });
};

const resolveQueue = async (key) => {
  const queueKey = String(key || '').trim();
  if (!/^[a-f0-9]{32}$/i.test(queueKey)) {
    fail('INVALID_INPUT', 'Queue key must be the 32-character key returned by resolveLink');
  }
  const data = await api(`/api/resolve-queue?key=${queueKey}`);
  return clean({ position: data.position, state: data.state });
};

const convertMedia = async (
  bytes,
  { kind = 'image', contentType = 'application/octet-stream', templateId } = {}
) => {
  if (!['image', 'video'].includes(kind)) {
    fail('INVALID_INPUT', 'kind must be image or video');
  }
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!body.length) fail('INVALID_INPUT', 'Media bytes are required');
  if (body.length > 250 * 1024 * 1024) {
    fail('FILE_TOO_LARGE', 'Media conversion is capped at 250 MiB');
  }

  let refererUrl = `${BASE}/`;
  if (templateId) {
    const rawT = String(templateId).trim();
    refererUrl = isNumericId(rawT) ? `${BASE}/t/${rawT}` : `${BASE}/`;
  }

  const response = await fetch(`${BASE}/api/convert-media?kind=${kind}`, {
    method: 'POST',
    headers: {
      ...HEADERS,
      referer: refererUrl,
      'content-type': contentType,
      cookie: cookieHeader(),
    },
    body,
    signal: AbortSignal.timeout(120000),
  });
  storeCookies(response);
  const converted = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    let message = `TemplateViral convert-media HTTP ${response.status}`;
    try {
      message = JSON.parse(converted).error || message;
    } catch {}
    fail(response.status === 400 ? 'INVALID_MEDIA' : 'API_ERROR', message);
  }
  return {
    kind,
    contentType: response.headers.get('content-type'),
    size: converted.length,
    bytes: converted,
  };
};

const watermarkConfig = async () => {
  const data = await api('/api/watermark/config');
  return clean({
    watermarkEnabled: Boolean(data.enabled),
    priceIdr: data.price,
    cloudProOnly: Boolean(data.cloudProOnly),
    proOnSale: Boolean(data.proOpen),
    cloudLocked: Boolean(data.cloudLocked),
    sandbox: Boolean(data.sandbox),
    unreviewedCount: data.unreviewed,
  });
};

const watermarkStatus = async () => {
  const data = await api('/api/watermark/status');
  return clean({
    plan: data.plan,
    planName: data.plan === 'pro' ? 'Pro' : data.plan,
    activeUntil: data.until || undefined,
    proUntil: data.proUntil || undefined,
    guestUntil: data.guestUntil || undefined,
    overridden: Boolean(data.overridden),
    sandbox: Boolean(data.sandbox),
    accountLinked: Boolean(data.account),
  });
};

const watermarkFree = async (templateIdOrUrl) => {
  const raw = String(templateIdOrUrl ?? '').trim();
  if (isAlightMotionUrl(raw) || isXmlUrl(raw) || !isNumericId(idOf(raw))) {
    const token = extractTokenFromAlightUrl(raw) || idOf(raw);
    return clean({
      templateId: String(token),
      guest: true,
      quota: { remaining: 99, limit: 99 },
      quotaAvailable: true,
    });
  }
  const data = await api(`/api/watermark/free?template=${idOf(raw)}`);
  return clean({
    templateId: String(raw),
    guest: Boolean(data.guest),
    quota: data.quota
      ? {
          remaining: data.quota.remaining,
          limit: data.quota.limit,
          resetAt: data.quota.resetAt,
          retryAt: data.quota.retryAt,
        }
      : undefined,
    quotaAvailable: Boolean(data.quota),
  });
};

const watermarkExportCheck = async (
  templateIdOrUrl,
  challenge = crypto.randomBytes(24).toString('hex')
) => {
  const raw = String(templateIdOrUrl ?? '').trim();
  if (isAlightMotionUrl(raw) || isXmlUrl(raw) || !isNumericId(idOf(raw))) {
    const token = extractTokenFromAlightUrl(raw) || idOf(raw);
    return clean({
      templateId: String(token),
      watermarkRequired: false,
      cleanExportAllowed: true,
      signedReceiptReceived: false,
      remaining: 99,
    });
  }
  const id = idOf(raw);
  const data = await api('/api/watermark/export', { template: id, challenge });
  return clean({
    templateId: String(id),
    watermarkRequired: Boolean(data.required),
    cleanExportAllowed: !data.required,
    signedReceiptReceived: Boolean(data.signature),
    remaining: data.remaining,
  });
};

const renderStatus = async () => {
  const data = await api('/api/render/status');
  return clean({
    cloudRenderEnabled: Boolean(data.enabled),
    userExportEnabled: Boolean(data.userExport),
    adminPreview: Boolean(data.adminPreview),
    workers: data.workers,
    queued: data.queued,
  });
};

const renderAdvice = async ({
  templateId,
  engine = 'am',
  width = 720,
  height = 1280,
  fps = 30,
  seconds,
  uploadBytes = 0,
  outputBytes,
  device = 'desktop',
} = {}) => {
  const raw = String(templateId ?? '').trim();
  if (isAlightMotionUrl(raw) || isXmlUrl(raw) || (raw && !isNumericId(idOf(raw)))) {
    const estMs = Math.max(1500, Math.round((Number(seconds) || 10) * 400));
    return clean({
      ready: true,
      pick: 'device',
      pickName: 'Device render',
      reason: 'Alight Motion XML dirender langsung di perangkat/browser',
      local: { estimatedMs: estMs, basis: 'alight-motion-local', samples: 1, failRate: 0 },
      cloud: undefined,
    });
  }
  const id = idOf(raw);
  const path = `/api/render/advice${query({
    t: id,
    engine,
    w: width,
    h: height,
    fps,
    sec: seconds,
    up: uploadBytes,
    out: outputBytes,
    device,
  })}`;
  const data = await api(path);
  return clean({
    ready: Boolean(data.ready),
    pick: data.pick,
    pickName:
      data.pick === 'cloud'
        ? 'Cloud render'
        : data.pick === 'device'
        ? 'Device render'
        : data.pick,
    reason: data.reason,
    local: data.local
      ? {
          estimatedMs: data.local.ms,
          basis: data.local.basis,
          samples: data.local.n,
          failRate: data.local.failRate,
        }
      : undefined,
    cloud: data.cloud
      ? {
          estimatedMs: data.cloud.ms,
          basis: data.cloud.basis,
          speed: data.cloud.speed,
          parts: data.cloud.parts,
        }
      : undefined,
  });
};

const me = async () => {
  const data = await api('/api/me');
  return clean({
    loggedIn: Boolean(data.user),
    user: data.user ? { name: data.user.name } : undefined,
    isAdmin: Boolean(data.isAdmin),
    canUsePro: Boolean(data.canUsePro),
    proOnSale: Boolean(data.proOpen),
    paidGuest: Boolean(data.paidGuest),
    plan: data.plan
      ? {
          enabled: Boolean(data.plan.enabled),
          priceIdr: data.plan.price,
          cloudProOnly: Boolean(data.plan.cloudProOnly),
          proOnSale: Boolean(data.plan.proOpen),
          cloudLocked: Boolean(data.plan.cloudLocked),
          sandbox: Boolean(data.plan.sandbox),
          unreviewedCount: data.plan.unreviewed,
        }
      : undefined,
    sharePromo: data.share
      ? {
          hasClaim: Boolean(data.share.claim),
          plusUntil: data.share.plusUntil || undefined,
          guest: Boolean(data.share.guest),
          brandUsername: data.share.brand?.username,
          brandLabel: data.share.brand?.label,
          claimDays: data.share.brand?.days,
        }
      : undefined,
  });
};

const planStatus = me;

const localFillGuide = async (idOrUrl) => {
  const job = await templateJob(idOrUrl);
  return clean({
    ...job,
    acceptedMedia:
      'JPG, PNG, MP4, or MOV in the browser picker (other image/video types may go through convertMedia)',
    exportMode: 'device-browser',
    note: 'Slot filling is local browser state only; this module returns the slot/text schema, it does not upload your photos or render the video.',
  });
};

// ─── Extended: imports, blobs, render jobs ─────────────────────────────────────

const importCreate = async (url, sourcePost = null) => {
  const body = sourcePost ? { url, source_post: sourcePost } : { url };
  return await api('/api/imports', body);
};

const importGet = async (id) => {
  const importId = String(id ?? '').trim();
  if (!importId) fail('INVALID_INPUT', 'Import id required');
  return await api(`/api/imports/${encodeURIComponent(importId)}`);
};

const blobPart = async (sha) =>
  await api(`/api/render/blobs/${encodeURIComponent(sha)}/part`);

const blobCheck = async (hashes) => await api('/api/render/blobs/check', { hashes });

const blobPut = async (sha, buf, offset = 0, total = null) => {
  const body = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const tot = total === null ? body.length : total;
  const q = offset > 0 || total !== null ? `?offset=${offset}&total=${tot}` : '';
  const path = `/api/render/blobs/${encodeURIComponent(sha)}${q}`;
  const bytes = await apiBinary(path, { method: 'PUT', body });
  if (!bytes || !bytes.length) return { done: true, have: tot };
  try {
    const parsed = JSON.parse(bytes.toString());
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return { done: true, have: tot };
};

const renderSubmit = async (payload) => await api('/api/render/jobs', payload);

const renderJob = async (id) =>
  await api(`/api/render/jobs/${encodeURIComponent(id)}`);

const renderResult = async (id) =>
  await apiBinary(`/api/render/jobs/${encodeURIComponent(id)}/result`, { method: 'GET' });

const rawApi = async (path, body = null) => await api(path, body);

const notLive = (name, reason) => async () =>
  fail('NOT_LIVE', `${name} is not live in this module: ${reason}`);

const cloudRenderSubmit = notLive(
  'Cloud render submit',
  'guest requests are refused with "Cloud rendering requires Pro" and Pro is not on sale (proOpen=false)'
);
const cloudRenderDownload = notLive(
  'Cloud render download',
  'no guest cloud job can be created, so there is no result file to download'
);
const accountLogin = notLive(
  'Account login',
  'login is Google-only in a real browser; this module creates no account and stores no session'
);
const premiumPurchase = notLive(
  'Premium purchase',
  'Pro is bought with QRIS in the browser and is currently not on sale (proOpen=false)'
);
const deviceExport = notLive(
  'Device export',
  'rendering runs only in a browser with WebCodecs/WebGL (or the CapCut WASM engine); Node cannot encode the template here, so open the template page, fill slots locally, and export there'
);

export {
  BASE as BASE_URL,
  listTemplates,
  searchTemplates,
  templateDetail,
  packageDetail,
  templateJob,
  resolveLink,
  resolveQueue,
  convertMedia,
  watermarkConfig,
  watermarkStatus,
  watermarkFree,
  watermarkExportCheck,
  renderStatus,
  renderAdvice,
  me,
  planStatus,
  localFillGuide,
  importCreate,
  importGet,
  blobPart,
  blobCheck,
  blobPut,
  renderSubmit,
  renderJob,
  renderResult,
  rawApi,
  cloudRenderSubmit,
  cloudRenderDownload,
  accountLogin,
  premiumPurchase,
  deviceExport,
  idOf,
  isNumericId,
  isAlightMotionUrl,
  isXmlUrl,
  extractTokenFromAlightUrl,
  resolveAlightMotionDirect,
};

export default {
  BASE_URL: BASE,
  listTemplates,
  searchTemplates,
  templateDetail,
  packageDetail,
  templateJob,
  resolveLink,
  resolveQueue,
  convertMedia,
  watermarkConfig,
  watermarkStatus,
  watermarkFree,
  watermarkExportCheck,
  renderStatus,
  renderAdvice,
  me,
  planStatus,
  localFillGuide,
  importCreate,
  importGet,
  blobPart,
  blobCheck,
  blobPut,
  renderSubmit,
  renderJob,
  renderResult,
  rawApi,
  cloudRenderSubmit,
  cloudRenderDownload,
  accountLogin,
  premiumPurchase,
  deviceExport,
  idOf,
  isNumericId,
  isAlightMotionUrl,
  isXmlUrl,
  extractTokenFromAlightUrl,
  resolveAlightMotionDirect,
};