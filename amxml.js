'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { XML } = require('@libs/xml');

// ═══════════════════════════════════════════════════════════════════
// PUBLIC API
// ═══════════════════════════════════════════════════════════════════

function parseAmXmlFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseAmXmlString(raw, path.basename(filePath));
}

function parseAmXmlString(xmlString, sourceName = 'upload.xml') {
  let doc;
  try {
    doc = XML.parse(xmlString);
  } catch (err) {
    throw new Error(`XML tidak valid: ${err.message}`);
  }

  const scene = doc.scene;
  if (!scene || typeof scene !== 'object') {
    throw new Error(
      'Root element <scene> tidak ditemukan. Pastikan ini file XML Alight Motion yang valid.'
    );
  }

  const sceneW = Number(scene.width) || 1080;
  const sceneH = Number(scene.height) || 1920;
  const totalTimeMs = Number(scene.totalTime) || 0;
  const fps = Number(scene.fps) || 30;

  const shapes = findAllShapes(scene);
  const mediaList = toArray(scene.media);

  const media = mediaList.map((m, i) => {
    const type = m.type || 'unknown';
    const category = categorizeMedia(type);
    const uri = m.uri || null;
    const filename = m.filename || null;
    const shape = findShapeForMedia(shapes, uri, filename, i);

    const layer = shape ? {
      id: shape.id || null,
      label: shape.label || null,
      startTimeMs: Number(shape.startTime) || 0,
      endTimeMs: Number(shape.endTime) || totalTimeMs || 5000,
      transform: extractTransform(shape, sceneW, sceneH),
    } : null;

    return {
      index: i + 1,
      uri,
      filename,
      title: m.title || null,
      type,
      category,
      durationMs: m.duration ? Number(m.duration) / 1000 : null,
      size: m.size ? Number(m.size) : null,
      width: m.width ? Number(m.width) : null,
      height: m.height ? Number(m.height) : null,
      fps: m.fps ? Number(m.fps) : null,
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
    parsedAt: new Date().toISOString(),
    scene: {
      title: scene.title || '(tanpa judul)',
      width: sceneW,
      height: sceneH,
      exportWidth: Number(scene.exportWidth) || sceneW,
      exportHeight: Number(scene.exportHeight) || sceneH,
      ratio: gcdRatio(sceneW, sceneH),
      fps,
      totalTimeMs,
      durationSec: totalTimeMs / 1000,
      bgcolor: scene.bgcolor || '#000000',
      amver: scene.amver ? Number(scene.amver) : null,
      am: scene.am || null,
      platform: scene.amplatform || null,
    },
    media,
    mediaStats,
    layers: shapes,
    layerStats,
    isUsableAsTemplate: mediaStats.image > 0,
    warnings: buildWarnings(mediaStats, layerStats, totalTimeMs),
  };
}

// ═══════════════════════════════════════════════════════════════════
// EXTRACT TRANSFORM
// ═══════════════════════════════════════════════════════════════════

function extractTransform(shape, sceneW, sceneH) {
  const t = {
    x: sceneW / 2,
    y: sceneH / 2,
    scaleX: 100,
    scaleY: 100,
    rotation: 0,
    opacity: 100,
  };

  const props = toArray(shape.property);
  const transformProp = props.find((p) => p?.name === 'transform');

  if (transformProp) {
    const sub = toArray(transformProp.property);

    const locProp = sub.find((p) => p?.name === 'location');
    if (locProp) {
      const kf = toArray(locProp.keyframe)[0];
      if (kf?.v) {
        const parts = String(kf.v).split(',').map(Number);
        if (Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          t.x = parts[0];
          t.y = parts[1];
        }
      }
    }

    const scaleProp = sub.find((p) => p?.name === 'scale');
    if (scaleProp) {
      const kf = toArray(scaleProp.keyframe)[0];
      if (kf?.v) {
        const parts = String(kf.v).split(',').map(Number);
        if (Number.isFinite(parts[0])) t.scaleX = parts[0];
        if (Number.isFinite(parts[1])) t.scaleY = parts[1];
      }
    }

    const rotProp = sub.find((p) => p?.name === 'rotation');
    if (rotProp) {
      const kf = toArray(rotProp.keyframe)[0];
      if (kf?.v) {
        const r = Number(kf.v);
        if (Number.isFinite(r)) t.rotation = r;
      }
    }
  }

  const opacityProp =
    props.find((p) => p?.name === 'opacity') ||
    toArray(transformProp?.property).find((p) => p?.name === 'opacity');

  if (opacityProp) {
    const kf = toArray(opacityProp.keyframe)[0];
    if (kf?.v) {
      const o = Number(kf.v);
      if (Number.isFinite(o)) t.opacity = o;
    }
  }

  return t;
}

// ═══════════════════════════════════════════════════════════════════
// MATCH MEDIA → SHAPE
// ═══════════════════════════════════════════════════════════════════

function findShapeForMedia(shapes, uri, filename, index) {
  // Strategy 1: shape dengan <string> cocok uri/filename
  for (const shape of shapes) {
    const s = String(shape.string || '').trim();
    if (!s) continue;
    if (uri && (s === uri || s.endsWith(uri) || uri.endsWith(s))) return shape;
    if (filename && (s === filename || s.endsWith(filename) || filename.endsWith(s))) return shape;
  }

  // Strategy 2: shape dengan fillType media/image (index-based)
  const mediaShapes = shapes.filter(
    (sh) => sh.tag === 'shape' && (sh.fillType === 'media' || sh.fillType === 'image')
  );
  if (mediaShapes[index]) return mediaShapes[index];

  // Strategy 3: shape apapun (index-based)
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

    if (node.embedScene) {
      for (const es of toArray(node.embedScene)) {
        shapes.push({
          tag: 'embedScene',
          id: es.id || null,
          label: es.label || null,
          startTime: Number(es.startTime) || 0,
          endTime: Number(es.endTime) || 0,
          fillType: es.fillType || null,
          string: es.string || null,
          property: es.property || null,
          keyframeCount: countKeyframes(es),
          depth,
        });
        walk(es, depth + 1);
      }
    }

    for (const tag of ['shape', 'text', 'null', 'solid', 'precomp']) {
      if (node[tag]) {
        for (const l of toArray(node[tag])) {
          shapes.push({
            tag,
            id: l.id || null,
            label: l.label || null,
            startTime: Number(l.startTime) || 0,
            endTime: Number(l.endTime) || 0,
            fillType: l.fillType || null,
            string: l.string || null,
            property: l.property || null,
            keyframeCount: countKeyframes(l),
            depth,
          });
          walk(l, depth + 1);
        }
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
    if (Array.isArray(n)) { n.forEach(walk); return; }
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

function categorizeMedia(mime) {
  const s = String(mime || '').toLowerCase();
  if (s.startsWith('image/')) return 'image';
  if (s.startsWith('video/')) return 'video';
  if (s.startsWith('audio/')) return 'audio';
  return 'other';
}

function buildWarnings(mediaStats, layerStats, totalTimeMs) {
  const w = [];
  if (mediaStats.total === 0) w.push('Tidak ada <media> yang dideklarasikan — preset hanya berisi shape/text.');
  if (mediaStats.image === 0) w.push('Tidak ada media gambar — editor foto tidak tersedia untuk preset ini.');
  if (totalTimeMs === 0) w.push('totalTime = 0 — durasi scene tidak terdefinisi.');
  if (layerStats.total === 0) w.push('Tidak ada layer yang terdeteksi — struktur XML mungkin tidak standar.');
  return w;
}

function toArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function gcdRatio(w, h) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(Math.round(w), Math.round(h));
  return `${Math.round(w) / d}:${Math.round(h) / d}`;
}

module.exports = { parseAmXmlFile, parseAmXmlString };