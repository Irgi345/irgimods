'use strict';

const express = require('express');

// Wrapper app agar middleware rewrite bisa jalan SEBELUM route server.js
const app = express();

// ─── Vercel header rewrite (jalan paling awal) ────────────────────
app.use((req, res, next) => {
  const h = req.headers;

  // Vercel bisa mengirim path asli di salah satu header ini
  const orig =
    h['x-original-url'] ||
    h['x-forwarded-uri'] ||
    h['x-vercel-original-path'] ||
    h['x-rewrite-url'] ||
    h['x-matched-path'];

  let rewritten = false;

  if (typeof orig === 'string' && orig.startsWith('/api') && req.url !== orig) {
    req.url = orig;
    req.originalUrl = orig;
    rewritten = true;
  }

  // Fallback: bila function dipanggil langsung di /api/index.js
  if (
    req.url === '/api/index.js' ||
    req.url === '/index.js' ||
    req.url.startsWith('/api/index.js?') ||
    req.url.startsWith('/index.js?')
  ) {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    req.url = '/api/health' + qs;
    req.originalUrl = '/api/health' + qs;
    rewritten = true;
  }

  // Bersihkan header agar middleware server.js tidak rewrite dua kali
  if (rewritten) {
    delete req.headers['x-original-url'];
    delete req.headers['x-forwarded-uri'];
    delete req.headers['x-vercel-original-path'];
    delete req.headers['x-rewrite-url'];
    delete req.headers['x-matched-path'];
  }

  next();
});

// ─── Mount aplikasi server.js (routes lengkap) ────────────────────
// app.use(subApp) di root → req.url TIDAK di-strip, semua route server.js
// (/api/health, /api/info, /api/export, /api/amxml/*, dst) tetap match.
const serverApp = require('../server');
app.use(serverApp);

module.exports = app;