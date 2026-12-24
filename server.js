/*
  server.js — IRGXYMODS
  Alight Motion Premium Activation
  ─────────────────────────────────────────────────────────────
  • Local     : node server.js   → http://localhost:3300
  • Vercel    : module.exports = app
  ─────────────────────────────────────────────────────────────
*/

'use strict';

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const cors    = require('cors');

/* ─────────────────────────────────────────────────────────────
   ENV
   ───────────────────────────────────────────────────────────── */
const PORT      = Number(process.env.PORT) || 3300;
const NODE_ENV  = process.env.NODE_ENV || 'development';
const IS_PROD   = NODE_ENV === 'production';
const IS_VERCEL = Boolean(process.env.VERCEL) || process.env.VERCEL_ENV != null;
const IS_MAIN   = require.main === module;
const IS_LOCAL  = IS_MAIN && !IS_VERCEL;

const CORS_ORIGINS = (process.env.CORS_ORIGIN || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

/* ─────────────────────────────────────────────────────────────
   RESOLVE PUBLIC DIR & INDEX FILE (multi-candidate, Vercel-safe)
   ───────────────────────────────────────────────────────────── */
function resolvePublicDir() {
  const candidates = [
    path.join(__dirname, 'public'),
    path.join(process.cwd(), 'public'),
    path.join(process.cwd(), '..', 'public'),
    path.join(__dirname, '..', 'public'),
    '/var/task/public',
    '/var/task/user/public',
  ];

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch (_) { /* ignore */ }
  }
  return path.join(__dirname, 'public');
}

function resolveIndexFile(publicDir) {
  const names = ['index-public.html', 'index.html'];
  for (const name of names) {
    const p = path.join(publicDir, name);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (_) { /* ignore */ }
  }
  return path.join(publicDir, 'index-public.html');
}

const PUBLIC_DIR = resolvePublicDir();
const INDEX_FILE = resolveIndexFile(PUBLIC_DIR);

/* ─────────────────────────────────────────────────────────────
   APP
   ───────────────────────────────────────────────────────────── */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ─────────────────────────────────────────────────────────────
   SECURITY HEADERS
   ───────────────────────────────────────────────────────────── */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

/* ─────────────────────────────────────────────────────────────
   CORS
   ───────────────────────────────────────────────────────────── */
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.includes('*')) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false,
  maxAge: 86400,
}));

/* ─────────────────────────────────────────────────────────────
   BODY PARSERS
   ───────────────────────────────────────────────────────────── */
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

/* ─────────────────────────────────────────────────────────────
   HEALTH CHECK
   ───────────────────────────────────────────────────────────── */
app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    service: 'irgxymods',
    env: NODE_ENV,
    vercel: IS_VERCEL,
    publicDir: PUBLIC_DIR,
    indexExists: fs.existsSync(INDEX_FILE),
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

/* ─────────────────────────────────────────────────────────────
   API ROUTER (safe load — tidak crash kalau file belum di-rename)
   ───────────────────────────────────────────────────────────── */
let apiRoutes;
try {
  apiRoutes = require('./app/api/route');
  if (typeof apiRoutes !== 'function') {
    throw new Error('./app/api/route.js tidak mengekspor Express Router');
  }
} catch (err) {
  console.error('[IRGXYMODS] Gagal load ./app/api/route:', err.message);
  apiRoutes = express.Router();
  apiRoutes.use((req, res) => {
    res.status(500).json({
      success: false,
      message: 'API router gagal dimuat. Cek nama file & path require().',
      detail: IS_PROD ? undefined : err.message,
    });
  });
}
app.use('/api', apiRoutes);

/* ─────────────────────────────────────────────────────────────
   STATIC FILES
   ───────────────────────────────────────────────────────────── */
app.use(express.static(PUBLIC_DIR, {
  etag: true,
  lastModified: true,
  index: false, // handle "/" explicitly agar index-public.html pasti ter-serve
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (/\.(html?|css|js|mjs|json)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (/\.(png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));

/* ─────────────────────────────────────────────────────────────
   SERVE INDEX UNTUK "/"
   ───────────────────────────────────────────────────────────── */
function serveIndex(res, next) {
  if (!fs.existsSync(INDEX_FILE)) {
    return res.status(500).type('text/plain').send(
      'index-public.html tidak ditemukan di folder public/. ' +
      'Pastikan public/index-public.html ada di repo dan includeFiles aktif di vercel.json.'
    );
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(INDEX_FILE, err => {
    if (err) next(err);
  });
}

app.get(['/', '/index.html', '/index-public.html'], (req, res, next) => {
  serveIndex(res, next);
});

/* ─────────────────────────────────────────────────────────────
   404 HANDLER
   ───────────────────────────────────────────────────────────── */
app.use((req, res) => {
  if (req.path.startsWith('/api/') || req.path === '/api') {
    return res.status(404).json({
      success: false,
      message: `Endpoint tidak ditemukan: ${req.method} ${req.path}`,
    });
  }

  // SPA fallback: GET tanpa ekstensi file → kirim index
  if (req.method === 'GET' && !path.extname(req.path)) {
    return serveIndex(res, () => {
      res.status(404).type('text/plain').send('404 — Not Found');
    });
  }

  return res.status(404).type('text/plain').send('404 — Not Found');
});

/* ─────────────────────────────────────────────────────────────
   GLOBAL ERROR HANDLER
   ───────────────────────────────────────────────────────────── */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const isApi = req.path.startsWith('/api/') || req.path === '/api';

  console.error('[IRGXYMODS ERROR]', req.method, req.originalUrl, '→', err.message);

  if (res.headersSent) return;

  if (isApi) {
    return res.status(status).json({
      success: false,
      message: IS_PROD ? 'Internal server error' : (err.message || 'Unknown error'),
      ...(IS_PROD ? {} : { stack: err.stack }),
    });
  }

  if (err.code === 'ENOENT') {
    return res.status(500).type('text/plain').send(
      'File statis tidak ditemukan: ' + (IS_PROD ? path.basename(err.path || '') : err.path) +
      '. Pastikan public/ ter-bundle di Vercel.'
    );
  }

  return res.status(status).type('text/plain').send(
    IS_PROD ? 'Internal server error' : (err.message || 'Unknown error')
  );
});

/* ─────────────────────────────────────────────────────────────
   LOCAL SERVER (hanya jalan saat `node server.js`)
   ───────────────────────────────────────────────────────────── */
if (IS_LOCAL) {
  const server = app.listen(PORT, () => {
    console.log('');
    console.log('  ╔═════════════════════════════════════════════════════╗');
    console.log('  ║   IRGXYMODS · Alight Motion Premium Activation      ║');
    console.log('  ╚═════════════════════════════════════════════════════╝');
    console.log('');
    console.log(`  ▸ URL        http://localhost:${PORT}`);
    console.log(`  ▸ PUBLIC     ${PUBLIC_DIR}`);
    console.log(`  ▸ INDEX      ${INDEX_FILE}`);
    console.log(`  ▸ INDEX OK   ${fs.existsSync(INDEX_FILE)}`);
    console.log(`  ▸ ENV        ${NODE_ENV}`);
    console.log(`  ▸ CORS       ${CORS_ORIGINS.join(', ')}`);
    console.log('');
  });

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[FATAL] Port ${PORT} dipakai proses lain. Coba: PORT=3400 node server.js`);
    } else {
      console.error('[FATAL]', err);
    }
    process.exit(1);
  });

  const shutdown = sig => {
    console.log(`\n[${sig}] shutting down…`);
    server.close(() => {
      console.log('✓ server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/* ─────────────────────────────────────────────────────────────
   EXPORT UNTUK VERCEL
   ───────────────────────────────────────────────────────────── */
module.exports = app;
module.exports.app = app;
module.exports.handler = app;
