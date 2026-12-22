'use strict';

const fs = require('node:fs');
const path = require('node:path');

let FastXmlParser = null;
try { FastXmlParser = require('fast-xml-parser'); } catch {}
let LibsXml = null;
try { LibsXml = require('@libs/xml'); } catch {}

const ARRAY_TAGS = new Set([
  'media', 'shape', 'text', 'embedScene', 'null', 'solid', 'precomp',
  'property', 'keyframe', 'kf', 'fill', 'stroke', 'effect', 'blendMode', 'layer',
  'image', 'video', 'audio', 'group', 'transform', 'camera'
]);

const SHAPE_TAGS = ['shape', 'text', 'null', 'solid', 'precomp', 'embedScene', 'image', 'video'];

// ═══════════════════════════════════════════════════════════════════
// XML PARSING — Diadaptasi dari bevy_alight_motion (quick-xml)
// ═══════════════════════════════════════════════════════════════════

function parseXmlDocument(xmlString) {
  const str = String(xmlString || '').replace(/^\uFEFF/, '').trim();
  if (!str) throw new Error('XML kosong.');
  if (!/^<[\w:-]+/.test(str)) {
    throw new Error('Konten bukan XML valid (harus dimulai dengan tag pembuka).');
  }

  if (FastXmlParser && FastXmlParser.XMLParser) {
    try {
      const parser = new FastXmlParser.XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '',
        parseTagValue: false,
        parseAttributeValue: false,
        trimValues: true,
        isArray: (name) => ARRAY_TAGS.has(name),
      });
      const parsed = parser.parse(str);
      const scene = pickRoot(parsed);
      if (scene) return { scene, raw: parsed, parser: 'fast-xml-parser' };
    } catch {}
  }

  if (LibsXml) {
    try {
      const XMLObj = LibsXml.XML || LibsXml;
      const parseFn = XMLObj?.parse || LibsXml?.parse || LibsXml?.deserialize;
      if (typeof parseFn === 'function') {
        const parsed = parseFn(str);
        const scene = pickRoot(parsed);
        if (scene) return { scene, raw: parsed, parser: '@libs/xml' };
      }
    } catch {}
  }

  throw new Error(
    'Gagal memparse XML: library parser tidak tersedia atau struktur XML tidak dikenali.'
  );
}

function pickRoot(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;

  for (const key of ['scene', 'am-scene', 'amScene']) {
    const v = parsed[key];
    if (v) {
      const arr = toArray(v);
      if (arr[0] && typeof arr[0] === 'object') return arr[0];
    }
  }

  const proj = toArray(parsed.project)[0];
  if (proj && typeof proj === 'object') {
    for (const key of ['scene', 'am-scene', 'amScene']) {
      const v = proj[key];
      if (v) {
        const arr = toArray(v);
        if (arr[0] && typeof arr[0] === 'object') return arr[0];
      }
    }
  }

  for (const [k, v] of Object.entries(parsed)) {
    if (k.startsWith('?') || k.startsWith('@_') || k === '#text') continue;
    const first = Array.isArray(v) ? v[0] : v;
    if (first && typeof first === 'object' && (first.width || first.height)) return first;
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════
// PUBLIC API
// ═══════════════════════════════════════════════════════════════════

function parseAmXmlFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseAmXmlString(raw, path.basename(filePath));
}

function parseAmXmlString(xmlString, sourceName = 'upload.xml') {
  const rawXml = String(xmlString || '').replace(/^\uFEFF/, '');
  if (!rawXml.trim()) throw new Error('XML kosong. Pastikan file XML Alight Motion terisi.');

  let doc;
  try { doc = parseXmlDocument(rawXml); }
  catch (err) { throw new Error(`XML tidak valid: ${err.message}`); }

  const scene = doc.scene;
  if (!scene || typeof scene !== 'object') {
    throw new Error(
      'Root element <scene> tidak ditemukan. Pastikan ini file XML Alight Motion yang valid.'
    );
  }

  const sceneW = positiveNum(scene.width, 1080);
  const sceneH = positiveNum(scene.height, 1920);
  const totalTimeMs = Math.max(0, positiveNum(scene.totalTime, 0));
  const fps = positiveNum(scene.fps, 30);
  const bgcolor = attr(scene, 'bgcolor') || '#000000';

  const shapes = findAllShapes(scene);
  const mediaList = collectMedia(scene);

  const media = mediaList.map((m, i) => {
    const type = attr(m, 'type') || 'unknown';
    const category = categorizeMedia(type);
    const id = attr(m, 'id') || null;
    const uri = attr(m, 'uri') || null;
    const filename = attr(m, 'filename') || attr(m, 'title') || null;
    const title = attr(m, 'title') || filename;

    const shape = findShapeForMedia(shapes, { id, uri, filename, index: i });
    const layer = shape ? buildLayer(shape, sceneW, sceneH, totalTimeMs) : null;

    return {
      index: i + 1,
      id,
      uri,
      filename,
      title,
      type,
      category,
      durationMs: m.duration !== undefined ? Number(m.duration) / 1000 : null,
      size: m.size !== undefined ? Number(m.size) : null,
      width: m.width !== undefined ? Number(m.width) : null,
      height: m.height !== undefined ? Number(m.height) : null,
      fps: m.fps !== undefined ? Number(m.fps) : null,
      layer,
    };
  });

  const mediaStats = {
    total: media.length,
    image: media.filter((m) => m.category === 'image').length,
    video: media.filter((m) => m.category === 'video').length,
    audio: media.filter((m) => m.category === 'audio').length,
    other: media.filter((m) => m.category === 'other').length,
    totalBytes: media.reduce((s, m) => s + (m.size || 0), 0),
  };

  const layerStats = {
    total: shapes.length,
    shape: shapes.filter((l) => l.tag === 'shape').length,
    text: shapes.filter((l) => l.tag === 'text').length,
    embedScene: shapes.filter((l) => l.tag === 'embedScene').length,
    precomp: shapes.filter((l) => l.tag === 'precomp').length,
    other: shapes.filter((l) => !['shape', 'text', 'embedScene', 'precomp'].includes(l.tag)).length,
    withKeyframes: shapes.filter((l) => (l.keyframeCount || 0) > 0).length,
  };

  const warnings = buildWarnings(mediaStats, layerStats, totalTimeMs, rawXml.length);

  return {
    sourceName,
    rawXml,
    parsedAt: new Date().toISOString(),
    parser: doc.parser,
    scene: {
      title: attr(scene, 'title') || '(tanpa judul)',
      width: sceneW,
      height: sceneH,
      exportWidth: positiveNum(scene.exportWidth, sceneW),
      exportHeight: positiveNum(scene.exportHeight, sceneH),
      ratio: gcdRatio(sceneW, sceneH),
      fps,
      totalTimeMs,
      durationSec: totalTimeMs > 0 ? totalTimeMs / 1000 : 5,
      bgcolor,
      amver: scene.amver !== undefined ? Number(scene.amver) : null,
      am: attr(scene, 'am') || null,
      platform: attr(scene, 'amplatform') || null,
    },
    media,
    mediaStats,
    layers: shapes,
    layerStats,
    isUsableAsTemplate: mediaStats.image > 0 || layerStats.total > 0,
    warnings,
  };
}

// ═══════════════════════════════════════════════════════════════════
// LAYER BUILDING — dengan koordinat AM top-left origin
// ═══════════════════════════════════════════════════════════════════

function buildLayer(shape, sceneW, sceneH, totalTimeMs) {
  const startMs = numAttr(shape, 'startTime', 0);
  const rawEnd = numAttr(shape, 'endTime', 0);
  const endMs = rawEnd > 0 ? rawEnd : (totalTimeMs > 0 ? totalTimeMs : startMs + 5000);

  return {
    id: attr(shape, 'id') || null,
    label: attr(shape, 'label') || null,
    tag: shape.tag || 'shape',
    startTimeMs: startMs,
    endTimeMs: endMs,
    transform: extractTransform(shape, sceneW, sceneH),
    isPrecomp: shape.tag === 'precomp' || shape.tag === 'embedScene',
    ref: attr(shape, 'ref') || attr(shape, 'src') || null,
  };
}

// ═══════════════════════════════════════════════════════════════════
// FIND SHAPE FOR MEDIA — 4-pass deep search
// ═══════════════════════════════════════════════════════════════════

function findShapeForMedia(shapes, { id, uri, filename, index }) {
  const idStr = String(id ?? '').trim();
  const uriStr = String(uri ?? '').trim();
  const fnStr = String(filename ?? '').trim();

  // Pass 1: direct attributes
  for (const shape of shapes) {
    for (const key of ['string', 'src', 'media', 'uri', 'ref']) {
      const v = attr(shape, key);
      if (!v) continue;
      const s = String(v).trim();
      if (!s) continue;
      if (idStr && (s === idStr || s.endsWith('/' + idStr) || idStr.endsWith(s))) return shape;
      if (uriStr && (s === uriStr || s.endsWith(uriStr) || uriStr.endsWith(s))) return shape;
      if (fnStr && (s === fnStr || s.endsWith(fnStr) || fnStr.endsWith(s))) return shape;
    }
  }

  // Pass 2: deep property tree search
  for (const shape of shapes) {
    if (!shape.property) continue;
    if (deepSearchMediaRef(shape.property, idStr, uriStr, fnStr)) return shape;
  }

  // Pass 3: fillType match
  const mediaShapes = shapes.filter((sh) => {
    const ft = String(attr(sh, 'fillType') || '').toLowerCase();
    return ft === 'media' || ft === 'image' || ft === 'video' || ft === 'picture' || ft === 'bitmap';
  });
  if (mediaShapes[index]) return mediaShapes[index];

  // Pass 4: shape fallback
  const shapeShapes = shapes.filter((sh) => sh.tag === 'shape');
  if (shapeShapes[index]) return shapeShapes[index];

  return null;
}

function deepSearchMediaRef(node, mediaId, mediaUri, mediaFilename, depth = 0) {
  if (depth > 12 || !node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((n) => deepSearchMediaRef(n, mediaId, mediaUri, mediaFilename, depth + 1));
  }

  for (const key of ['value', 'string', 'src', 'ref']) {
    const v = attr(node, key);
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (!s) continue;
    if (mediaId && s === mediaId) return true;
    if (mediaUri && s === mediaUri) return true;
    if (mediaFilename && s === mediaFilename) return true;
  }

  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_') || k.startsWith('?') || k === '#text') continue;
    if (deepSearchMediaRef(v, mediaId, mediaUri, mediaFilename, depth + 1)) return true;
  }
  return false;
}

// ═══════════════════════════════════════════════════════════════════
// TRANSFORM EXTRACTION — adaptasi dari bevy_alight_motion AmTransform
// ═══════════════════════════════════════════════════════════════════

function extractTransform(shape, sceneW, sceneH) {
  const base = {
    x: sceneW / 2,
    y: sceneH / 2,
    scaleX: 100,
    scaleY: 100,
    rotation: 0,
    opacity: 100,
    pivot: { x: 0, y: 0 },
    keyframes: { location: [], scale: [], rotation: [], opacity: [] },
    easing: null,
  };

  const props = toArray(shape.property);
  const transformProp = props.find((p) => attr(p, 'name') === 'transform');

  const subSources = [];
  if (transformProp) subSources.push(...toArray(transformProp.property));
  subSources.push(...props);

  const findProp = (name) => subSources.find((p) => attr(p, 'name') === name);

  // Location
  const locProp = findProp('location');
  if (locProp) {
    const kfs = extractKeyframes(locProp);
    base.keyframes.location = kfs;
    const v = kfs.length ? String(kfs[0].v) : stringifyAttr(locProp, 'value');
    if (v) {
      const [a, b] = parsePair(v);
      if (a !== undefined) base.x = a;
      if (b !== undefined) base.y = b;
    }
    if (kfs.length && kfs[0].easing) base.easing = kfs[0].easing;
  }

  // Scale
  const scaleProp = findProp('scale');
  if (scaleProp) {
    const kfs = extractKeyframes(scaleProp);
    base.keyframes.scale = kfs;
    const v = kfs.length ? String(kfs[0].v) : stringifyAttr(scaleProp, 'value');
    if (v) {
      const [a, b] = parsePair(v);
      if (a !== undefined) base.scaleX = a;
      if (b !== undefined) base.scaleY = b;
      else if (a !== undefined) base.scaleY = a;
    }
  }

  // Rotation
  const rotProp = findProp('rotation');
  if (rotProp) {
    const kfs = extractKeyframes(rotProp);
    base.keyframes.rotation = kfs;
    const v = kfs.length ? String(kfs[0].v) : stringifyAttr(rotProp, 'value');
    if (v) {
      const r = parseSingle(v);
      if (r !== undefined) base.rotation = r;
    }
  }

  // Opacity
  const opProp = findProp('opacity');
  if (opProp) {
    const kfs = extractKeyframes(opProp);
    base.keyframes.opacity = kfs;
    const v = kfs.length ? String(kfs[0].v) : stringifyAttr(opProp, 'value');
    if (v) {
      const o = parseSingle(v);
      if (o !== undefined) base.opacity = o;
    }
  }

  // Pivot
  const pivotProp = findProp('pivot');
  if (pivotProp) {
    const v = stringifyAttr(pivotProp, 'value');
    if (v) {
      const [px, py] = parsePair(v);
      if (px !== undefined) base.pivot.x = px;
      if (py !== undefined) base.pivot.y = py;
    }
  }

  return base;
}

// ═══════════════════════════════════════════════════════════════════
// KEYFRAMES — dengan dukungan penuh bevy_alight_motion Easing
// ═══════════════════════════════════════════════════════════════════

function extractKeyframes(prop) {
  const kfArr = toArray(prop?.keyframe);
  const raw = kfArr.length ? kfArr : toArray(prop?.kf);
  const kfs = [];

  for (const kf of raw) {
    if (!kf || typeof kf !== 'object') continue;
    const t = numAttr(kf, 't', 0);
    const v = attr(kf, 'v');
    if (v === undefined || v === null) continue;

    const k = { t, v: String(v) };

    // Easing: teks seperti "cubic-bezier(0.25,0.1,0.25,1)" atau "step" atau "bounce"
    const easing = attr(kf, 'e') || attr(kf, 'easing');
    if (easing !== undefined) k.easing = String(easing);

    // Curve handle (jika ada)
    const c = attr(kf, 'c');
    if (c !== undefined) k.c = String(c);

    // Step parameter
    const s = attr(kf, 's');
    if (s !== undefined) k.s = String(s);

    kfs.push(k);
  }

  kfs.sort((a, b) => a.t - b.t);
  return kfs;
}

// ═══════════════════════════════════════════════════════════════════
// SHAPE COLLECTION — general walk (menangkap nested layer/group)
// ═══════════════════════════════════════════════════════════════════

function findAllShapes(scene) {
  const shapes = [];
  walkNode(scene, 'scene', 0, shapes);
  return shapes;
}

function walkNode(node, tagName, depth, shapes) {
  if (depth > 35) return;

  if (typeof node === 'string') {
    if (tagName && SHAPE_TAGS.includes(tagName)) {
      shapes.push(makeShapeRecord(tagName, { '#text': node }, depth));
    }
    return;
  }

  if (!node || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const n of node) walkNode(n, tagName, depth, shapes);
    return;
  }

  if (tagName && SHAPE_TAGS.includes(tagName)) {
    shapes.push(makeShapeRecord(tagName, node, depth));
  }

  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_') || k.startsWith('?') || k === '#text') continue;
    walkNode(v, k, depth + 1, shapes);
  }
}

function makeShapeRecord(tag, node, depth) {
  return {
    tag,
    id: attr(node, 'id') || null,
    label: attr(node, 'label') || null,
    startTime: numAttr(node, 'startTime', 0),
    endTime: numAttr(node, 'endTime', 0),
    fillType: attr(node, 'fillType') || null,
    string: stringOf(node),
    property: node.property || null,
    keyframeCount: countKeyframes(node),
    depth,
    ref: attr(node, 'ref') || attr(node, 'src') || null,
  };
}

function stringOf(node) {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return null;
  const s = attr(node, 'string');
  if (s !== undefined && s !== null) return String(s);
  if (typeof node['#text'] === 'string') return node['#text'];
  return null;
}

function countKeyframes(node) {
  let count = 0;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'keyframe' || k === 'kf') {
        count += Array.isArray(v) ? v.length : 1;
      } else if (!k.startsWith('@_') && !k.startsWith('?') && k !== '#text') {
        walk(v);
      }
    }
  };
  walk(node);
  return count;
}

// ═══════════════════════════════════════════════════════════════════
// MEDIA COLLECTION
// ═══════════════════════════════════════════════════════════════════

function collectMedia(scene) {
  const found = [];
  for (const m of toArray(scene.media)) found.push(m);
  for (const proj of toArray(scene.project)) {
    if (proj && typeof proj === 'object') {
      for (const m of toArray(proj.media)) found.push(m);
    }
  }
  return found;
}

// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════

function attr(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  let v = obj[key] !== undefined ? obj[key] : obj[`@_${key}`];
  if (Array.isArray(v)) v = v[0];
  if (v && typeof v === 'object' && typeof v['#text'] === 'string') return v['#text'];
  return v;
}

function stringifyAttr(obj, key) {
  const v = attr(obj, key);
  if (v === undefined || v === null) return '';
  return String(v);
}

function numAttr(obj, key, fallback = 0) {
  const v = Number(attr(obj, key));
  return Number.isFinite(v) ? v : fallback;
}

function positiveNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parsePair(v) {
  if (v === undefined || v === null) return [undefined, undefined];
  const str = String(v).trim();
  if (!str) return [undefined, undefined];
  const parts = str.split(',').map((s) => s.trim());
  const parseOne = (p) => {
    if (!p) return undefined;
    const n = Number(p);
    return Number.isFinite(n) ? n : undefined;
  };
  const a = parseOne(parts[0]);
  const b = parts[1] !== undefined ? parseOne(parts[1]) : a;
  return [a, b];
}

function parseSingle(v) {
  if (v === undefined || v === null) return undefined;
  const str = String(v).trim();
  if (!str) return undefined;
  const first = str.split(',')[0].trim();
  if (!first) return undefined;
  const n = Number(first);
  return Number.isFinite(n) ? n : undefined;
}

function categorizeMedia(mime) {
  const s = String(mime || '').toLowerCase();
  if (s.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|avif|heic)$/i.test(s)) return 'image';
  if (s.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(s)) return 'video';
  if (s.startsWith('audio/') || /\.(mp3|m4a|wav|aac|ogg|opus|flac)$/i.test(s)) return 'audio';
  return 'other';
}

function buildWarnings(mediaStats, layerStats, totalTimeMs, xmlLength) {
  const w = [];
  if (mediaStats.total === 0) {
    w.push('Tidak ada <media> yang dideklarasikan — preset hanya berisi shape/text.');
  }
  if (mediaStats.image === 0 && mediaStats.video === 0) {
    w.push('Tidak ada media gambar/video — Anda tetap bisa render layer shape/text atau upload foto manual.');
  }
  if (totalTimeMs === 0) {
    w.push('totalTime = 0 — durasi scene memakai fallback 5 detik.');
  }
  if (layerStats.total === 0) {
    w.push('Tidak ada layer yang terdeteksi — struktur XML mungkin tidak standar.');
  }
  if (xmlLength > 10 * 1024 * 1024) {
    w.push('XML sangat besar (>10 MB) — mungkin butuh waktu parse lebih lama.');
  }
  return w;
}

function toArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function gcdRatio(w, h) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(w), Math.round(h)) || 1;
  return `${Math.round(w) / d}:${Math.round(h) / d}`;
}

module.exports = { parseAmXmlFile, parseAmXmlString };