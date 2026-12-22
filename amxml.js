'use strict';

const fs = require('node:fs');
const path = require('node:path');

let FastXmlParser = null;
try {
  FastXmlParser = require('fast-xml-parser');
} catch {}

let LibsXml = null;
try {
  LibsXml = require('@libs/xml');
} catch {}

const ARRAY_TAGS = new Set([
  'media', 'shape', 'text', 'embedScene', 'null', 'solid', 'precomp',
  'property', 'keyframe', 'kf', 'fill', 'stroke', 'effect', 'blendMode'
]);

function parseXmlDocument(xmlString) {
  const str = String(xmlString || '').replace(/^\uFEFF/, '').trim();
  if (!str) throw new Error('XML kosong.');

  // 1) fast-xml-parser (paling akurat untuk tag berulang & atribut AM XML)
  if (FastXmlParser && FastXmlParser.XMLParser) {
    const parser = new FastXmlParser.XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: true,
      isArray: (name) => ARRAY_TAGS.has(name),
    });
    const parsed = parser.parse(str);
    const scene = parsed?.scene?.[0] || parsed?.scene || parsed?.['am-scene']?.[0] || parsed?.['am-scene'];
    if (scene) return { scene, raw: parsed };
  }

  // 2) @libs/xml fallback
  if (LibsXml) {
    const XMLObj = LibsXml.XML || LibsXml;
    const parseFn = XMLObj?.parse || LibsXml?.parse;
    if (typeof parseFn === 'function') {
      const parsed = parseFn(str);
      const scene = toArray(parsed?.scene)[0] || toArray(parsed?.['am-scene'])[0];
      if (scene) return { scene, raw: parsed };
    }
  }

  throw new Error(
    'Gagal memparse XML: library parser tidak tersedia atau struktur XML tidak dikenali.'
  );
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
  let doc;
  try {
    doc = parseXmlDocument(rawXml);
  } catch (err) {
    throw new Error(`XML tidak valid: ${err.message}`);
  }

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

  const shapes = findAllShapes(scene);
  const mediaList = toArray(scene.media);

  const media = mediaList.map((m, i) => {
    const type = attr(m, 'type') || 'unknown';
    const category = categorizeMedia(type);
    const id = attr(m, 'id') || null;
    const uri = attr(m, 'uri') || null;
    const filename = attr(m, 'filename') || null;
    const title = attr(m, 'title') || null;

    const shape = findShapeForMedia(shapes, { id, uri, filename, index: i });

    const layer = shape
      ? {
          id: attr(shape, 'id') || null,
          label: attr(shape, 'label') || null,
          tag: shape.tag || 'shape',
          startTimeMs: numAttr(shape, 'startTime', 0),
          endTimeMs: numAttr(shape, 'endTime', totalTimeMs || 5000),
          transform: extractTransform(shape, sceneW, sceneH),
        }
      : null;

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
    other: shapes.filter((l) => !['shape', 'text', 'embedScene'].includes(l.tag)).length,
    withKeyframes: shapes.filter((l) => countKeyframes(l) > 0).length,
  };

  return {
    sourceName,
    rawXml,
    parsedAt: new Date().toISOString(),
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
      bgcolor: attr(scene, 'bgcolor') || '#000000',
      amver: scene.amver !== undefined ? Number(scene.amver) : null,
      am: attr(scene, 'am') || null,
      platform: attr(scene, 'amplatform') || null,
    },
    media,
    mediaStats,
    layers: shapes,
    layerStats,
    isUsableAsTemplate: mediaStats.image > 0 || layerStats.total > 0,
    warnings: buildWarnings(mediaStats, layerStats, totalTimeMs),
  };
}

// ═══════════════════════════════════════════════════════════════════
// EXTRACT TRANSFORM (DENGAN KEYFRAMES LENGKAP)
// ═══════════════════════════════════════════════════════════════════

function extractTransform(shape, sceneW, sceneH) {
  const base = {
    x: sceneW / 2,
    y: sceneH / 2,
    scaleX: 100,
    scaleY: 100,
    rotation: 0,
    opacity: 100,
    keyframes: {
      location: [],
      scale: [],
      rotation: [],
      opacity: [],
    },
  };

  const props = toArray(shape.property);
  const transformProp = props.find((p) => attr(p, 'name') === 'transform') || props[0];
  const sub = toArray(transformProp?.property);

  const locProp = sub.find((p) => attr(p, 'name') === 'location');
  if (locProp) {
    const kfs = extractKeyframes(locProp);
    base.keyframes.location = kfs;
    if (kfs.length) {
      const parts = String(kfs[0].v).split(',').map(Number);
      if (Number.isFinite(parts[0])) base.x = parts[0];
      if (Number.isFinite(parts[1])) base.y = parts[1];
    }
  }

  const scaleProp = sub.find((p) => attr(p, 'name') === 'scale');
  if (scaleProp) {
    const kfs = extractKeyframes(scaleProp);
    base.keyframes.scale = kfs;
    if (kfs.length) {
      const parts = String(kfs[0].v).split(',').map(Number);
      if (Number.isFinite(parts[0])) base.scaleX = parts[0];
      if (Number.isFinite(parts[1])) base.scaleY = parts[1];
    }
  }

  const rotProp = sub.find((p) => attr(p, 'name') === 'rotation');
  if (rotProp) {
    const kfs = extractKeyframes(rotProp);
    base.keyframes.rotation = kfs;
    if (kfs.length) {
      const r = Number(kfs[0].v);
      if (Number.isFinite(r)) base.rotation = r;
    }
  }

  const opacityProp =
    props.find((p) => attr(p, 'name') === 'opacity') ||
    sub.find((p) => attr(p, 'name') === 'opacity');

  if (opacityProp) {
    const kfs = extractKeyframes(opacityProp);
    base.keyframes.opacity = kfs;
    if (kfs.length) {
      const o = Number(kfs[0].v);
      if (Number.isFinite(o)) base.opacity = o;
    }
  }

  return base;
}

function extractKeyframes(prop) {
  const raw = toArray(prop?.keyframe || prop?.kf);
  return raw
    .map((kf) => {
      const t = numAttr(kf, 't', 0);
      const v = attr(kf, 'v');
      return v !== undefined ? { t, v } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.t - b.t);
}

// ═══════════════════════════════════════════════════════════════════
// MATCH MEDIA -> SHAPE
// ═══════════════════════════════════════════════════════════════════

function findShapeForMedia(shapes, { id, uri, filename, index }) {
  for (const shape of shapes) {
    const s = String(
      attr(shape, 'string') ||
      attr(shape, 'src') ||
      attr(shape, 'media') ||
      ''
    ).trim();
    if (!s) continue;

    if (id && (s === id || s.endsWith(id) || id.endsWith(s))) return shape;
    if (uri && (s === uri || s.endsWith(uri) || uri.endsWith(s))) return shape;
    if (filename && (s === filename || s.endsWith(filename) || filename.endsWith(s))) return shape;
  }

  const mediaShapes = shapes.filter(
    (sh) =>
      sh.tag === 'shape' &&
      ['media', 'image', 'video'].includes(String(attr(sh, 'fillType') || '').toLowerCase())
  );
  if (mediaShapes[index]) return mediaShapes[index];

  const shapeShapes = shapes.filter((sh) => sh.tag === 'shape');
  if (shapeShapes[index]) return shapeShapes[index];

  return null;
}

// ═══════════════════════════════════════════════════════════════════
// COLLECT SHAPES
// ═══════════════════════════════════════════════════════════════════

function findAllShapes(scene) {
  const shapes = [];

  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object') return;

    for (const es of toArray(node.embedScene)) {
      if (!es || typeof es !== 'object') continue;
      shapes.push({
        tag: 'embedScene',
        id: attr(es, 'id') || null,
        label: attr(es, 'label') || null,
        startTime: numAttr(es, 'startTime', 0),
        endTime: numAttr(es, 'endTime', 0),
        fillType: attr(es, 'fillType') || null,
        string: attr(es, 'string') || null,
        property: es.property || null,
        keyframeCount: countKeyframes(es),
        depth,
      });
      walk(es, depth + 1);
    }

    for (const tag of ['shape', 'text', 'null', 'solid', 'precomp']) {
      for (const l of toArray(node[tag])) {
        if (!l || typeof l !== 'object') continue;
        shapes.push({
          tag,
          id: attr(l, 'id') || null,
          label: attr(l, 'label') || null,
          startTime: numAttr(l, 'startTime', 0),
          endTime: numAttr(l, 'endTime', 0),
          fillType: attr(l, 'fillType') || null,
          string: attr(l, 'string') || null,
          property: l.property || null,
          keyframeCount: countKeyframes(l),
          depth,
        });
        walk(l, depth + 1);
      }
    }
  };

  walk(scene);
  return shapes;
}

function countKeyframes(node) {
  let count = 0;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'keyframe' || k === 'kf') {
        count += Array.isArray(v) ? v.length : 1;
      } else {
        walk(v);
      }
    }
  };
  walk(node);
  return count;
}

// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════

function attr(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  const v = obj[key] !== undefined ? obj[key] : obj[`@_${key}`];
  if (Array.isArray(v)) return v[0];
  return v;
}

function numAttr(obj, key, fallback = 0) {
  const v = Number(attr(obj, key));
  return Number.isFinite(v) ? v : fallback;
}

function positiveNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function categorizeMedia(mime) {
  const s = String(mime || '').toLowerCase();
  if (s.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(s)) return 'image';
  if (s.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(s)) return 'video';
  if (s.startsWith('audio/') || /\.(mp3|m4a|wav|aac|ogg)$/i.test(s)) return 'audio';
  return 'other';
}

function buildWarnings(mediaStats, layerStats, totalTimeMs) {
  const w = [];
  if (mediaStats.total === 0) w.push('Tidak ada <media> yang dideklarasikan — preset hanya berisi shape/text.');
  if (mediaStats.image === 0) w.push('Tidak ada media gambar — Anda tetap bisa render layer shape/text atau upload foto manual.');
  if (totalTimeMs === 0) w.push('totalTime = 0 — durasi scene memakai fallback 5 detik.');
  if (layerStats.total === 0) w.push('Tidak ada layer yang terdeteksi — struktur XML mungkin tidak standar.');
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