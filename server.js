/*
  server.js — IRGXYMODS
  Alight Motion Premium Activation
  ─────────────────────────────────────────────────────────────
  Dual-mode Express server:
    • Local     →  node server.js            (listen on PORT 3300)
    • Vercel    →  module.exports = app      (serverless handler)

  Notes:
    - Trust proxy enabled for Vercel / reverse proxies.
    - Graceful shutdown on SIGINT / SIGTERM (local only).
    - Global error handler + 404 handler (JSON for /api/*, text otherwise).
    - Static files from ./public with per-type cache headers.
    - Security headers (no extra deps).
    - Health check at /healthz.
*/

'use strict';

const express = require('express');
const path    = require('path');
const cors    = require('cors');

// ────────────────────────────────────────────────────────────────
// ENVIRONMENT
// ────────────────────────────────────────────────────────────────
const PORT      = Number(process.env.PORT) || 3300;
const NODE_ENV  = process.env.NODE_ENV || 'development';
const IS_PROD   = NODE_ENV === 'production';
const IS_VERCEL = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
const IS_MAIN   = require.main === module;
const IS_LOCAL  = IS_MAIN && !IS_VERCEL;

// CORS: "*" | "https://a.com" | "https://a.com,https://b.com"
const CORS_ORIGINS = (process.env.CORS_ORIGIN || '*')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

// ANSI color helpers (auto-disable when not a TTY or on Vercel)
const useColor = process.stdout.isTTY && !IS_VERCEL;
const C = useColor
  ? { r:'\x1b[0m', d:'\x1b[2m', b:'\x1b[1m', g:'\x1b[32m', y:'\x1b[33m', red:'\x1b[31m', c:'\x1b[36m' }
  : { r:'', d:'', b:'', g:'', y:'', red:'', c:'' };

// ────────────────────────────────────────────────────────────────
// APP BOOTSTRAP
// ────────────────────────────────────────────────────────────────
const app = express();

// Trust first proxy hop — req.ip, req.protocol, req.hostname work correctly
// behind Vercel / nginx / Cloudflare.
app.set('trust proxy', 1);

// Hide server fingerprint
app.disable('x-powered-by');

// ────────────────────────────────────────────────────────────────
// SECURITY HEADERS (minimal, zero-dep)
// ────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options',  'nosniff');
  res.setHeader('X-Frame-Options',         'SAMEORIGIN');
  res.setHeader('Referrer-Policy',         'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy',      'geolocation=(), microphone=(), camera=()');
  res.setHeader('X-XSS-Protection',        '0'); // modern browsers ignore; legacy hint
  next();
});

// ────────────────────────────────────────────────────────────────
// CORS
// ────────────────────────────────────────────────────────────────
const corsOpts = {
  origin(origin, cb) {
    // No Origin → curl, server-to-server, same-origin
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.includes('*')) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error(`Origin not allowed by CORS: ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false,
  maxAge: 86400,
};
app.use(cors(corsOpts));

// ────────────────────────────────────────────────────────────────
// BODY PARSERS
// ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// ────────────────────────────────────────────────────────────────
// REQUEST LOGGER (dev only — Vercel logs are captured separately)
// ────────────────────────────────────────────────────────────────
if (!IS_PROD && !IS_VERCEL) {
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const ms     = Number(process.hrtime.bigint() - t0) / 1e6;
      const status = res.statusCode;
      const color  = status >= 500 ? C.red
                   : status >= 400 ? C.y
                   : status >= 300 ? C.c
                   : C.g;
      const ts  = new Date().toISOString().slice(11, 19);
      const url = req.originalUrl.length > 40
                ? req.originalUrl.slice(0, 37) + '...'
                : req.originalUrl;
      console.log(
        `${C.d}${ts}${C.r} ` +
        `${C.b}${req.method.padEnd(6)}${C.r} ` +
        `${url.padEnd(40)} ` +
        `${color}${status}${C.r} ` +
        `${C.d}${ms.toFixed(1)}ms${C.r}`
      );
    });
    next();
  });
}

// ────────────────────────────────────────────────────────────────
// STATIC FILES: ./public
// ────────────────────────────────────────────────────────────────
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.static(PUBLIC_DIR, {
  etag: true,
  lastModified: true,
  index: false,             // we serve index explicitly below
  extensions: ['html'],     // /foo → /foo.html
  maxAge: IS_PROD ? '1h' : 0,
  setHeaders(res, filePath) {
    // Always revalidate HTML / CSS / JS so users get fresh builds
    if (/\.(html?|css|js|mjs|json)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    // Long-cache static assets
    else if (/\.(png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));

// ────────────────────────────────────────────────────────────────
// HEALTH CHECK
// ────────────────────────────────────────────────────────────────
app.get('/healthz', (req, res) => {
  res.json({
    ok:        true,
    service:   'irgxymods',
    env:       NODE_ENV,
    vercel:    IS_VERCEL,
    uptime:    Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ────────────────────────────────────────────────────────────────
// API ROUTES
// ────────────────────────────────────────────────────────────────
let apiRoutes;
try {
  apiRoutes = require('./app/api/route');
  if (typeof apiRoutes !== 'function') {
    throw new Error('app/api/route.js must export an Express Router');
  }
} catch (err) {
  console.error(`\n${C.red}${C.b}[FATAL]${C.r} Gagal load ${C.c}./app/api/route${C.r}`);
  console.error(`        ${err.message}\n`);
  console.error(`  ${C.y}Pastikan struktur berikut sudah benar:${C.r}`);
  console.error(`    ${C.c}app/api/route.js${C.r}                       ← main router`);
  console.error(`    ${C.c}app/api/<name>/route.js${C.r}               ← per-module router`);
  console.error(`    ${C.c}lib/auth.js${C.r} ${C.d}(bukan auth-lib.js)${C.r}`);
  console.error(`    ${C.c}lib/errors.js${C.r} ${C.d}(bukan errors-lib.js)${C.r}`);
  console.error(`    ${C.c}lib/stats.js${C.r} ${C.d}(bukan stats-lib.js)${C.r}`);
  console.error(`    ${C.c}data/stats.json${C.r} ${C.d}(bukan stats-data.json)${C.r}\n`);

  // Fallback router — app still boots, every /api/* returns 500 with hint
  apiRoutes = express.Router();
  apiRoutes.use((req, res) => {
    res.status(500).json({
      success: false,
      message: 'API routes failed to load. Check server logs.',
      error:   IS_PROD ? undefined : err.message,
    });
  });
}
app.use('/api', apiRoutes);

// ────────────────────────────────────────────────────────────────
// SERVE INDEX FOR "/"
// ────────────────────────────────────────────────────────────────
app.get('/', (req, res, next) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index-public.html'), err => {
    if (err) next(err);
  });
});

// ────────────────────────────────────────────────────────────────
// 404 HANDLER
// ────────────────────────────────────────────────────────────────
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({
      success: false,
      message: `Endpoint not found: ${req.method} ${req.path}`,
    });
  }
  return res.status(404).type('text/plain').send('404 — Not Found');
});

// ────────────────────────────────────────────────────────────────
// GLOBAL ERROR HANDLER  (must be last, 4 args)
// ────────────────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status  = err.status || err.statusCode || 500;
  const message = IS_PROD ? 'Internal server error' : (err.message || 'Unknown error');

  if (!IS_PROD) {
    console.error(`\n${C.red}[ERROR]${C.r} ${req.method} ${req.originalUrl}`);
    console.error(err.stack || err);
  }

  if (res.headersSent) return;

  if (req.path.startsWith('/api/')) {
    return res.status(status).json({
      success: false,
      message,
      ...(IS_PROD ? {} : { stack: err.stack }),
    });
  }
  return res.status(status).type('text/plain').send(message);
});

// ────────────────────────────────────────────────────────────────
// GRACEFUL SHUTDOWN (local only)
// ────────────────────────────────────────────────────────────────
function shutdown(signal, server) {
  console.log(`\n${C.y}[${signal}]${C.r} shutting down…`);
  server.close(err => {
    if (err) {
      console.error('Error closing server:', err);
      process.exit(1);
    }
    console.log(`${C.g}✓${C.r} server closed cleanly`);
    process.exit(0);
  });
  // Hard-kill if shutdown hangs > 10s
  setTimeout(() => {
    console.error(`${C.red}forced exit after 10s${C.r}`);
    process.exit(1);
  }, 10000).unref();
}

// ────────────────────────────────────────────────────────────────
// START (local only — Vercel uses module.exports)
// ────────────────────────────────────────────────────────────────
if (IS_LOCAL) {
  const server = app.listen(PORT, () => {
    console.log('');
    console.log(`${C.g}${C.b}  ╔═════════════════════════════════════════════════════╗${C.r}`);
    console.log(`${C.g}${C.b}  ║   IRGXYMODS · Alight Motion Premium Activation      ║${C.r}`);
    console.log(`${C.g}${C.b}  ╚═════════════════════════════════════════════════════╝${C.r}`);
    console.log('');
    console.log(`  ${C.d}▸ URL       ${C.r}http://localhost:${PORT}`);
    console.log(`  ${C.d}▸ ENV       ${C.r}${NODE_ENV}`);
    console.log(`  ${C.d}▸ API base  ${C.r}http://localhost:${PORT}/api`);
    console.log(`  ${C.d}▸ Health    ${C.r}http://localhost:${PORT}/healthz`);
    console.log(`  ${C.d}▸ CORS      ${C.r}${CORS_ORIGINS.join(', ')}`);
    console.log('');
  });

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n${C.red}[FATAL]${C.r} Port ${PORT} sudah dipakai proses lain.`);
      console.error(`        Tutup dulu process-nya, atau jalankan di port lain:`);
      console.error(`        ${C.d}PORT=3400 node server.js${C.r}\n`);
    } else {
      console.error(`\n${C.red}[FATAL]${C.r}`, err);
    }
    process.exit(1);
  });

  process.on('SIGINT',  () => shutdown('SIGINT',  server));
  process.on('SIGTERM', () => shutdown('SIGTERM', server));

  process.on('uncaughtException', err => {
    console.error(`\n${C.red}[UNCAUGHT EXCEPTION]${C.r}`, err);
  });
  process.on('unhandledRejection', reason => {
    console.error(`\n${C.red}[UNHANDLED REJECTION]${C.r}`, reason);
  });
}

// ────────────────────────────────────────────────────────────────
// EXPORT FOR VERCEL / SERVERLESS
// ────────────────────────────────────────────────────────────────
module.exports = app;