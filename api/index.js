'use strict';

const app = require('../server');

// Middleware normalisasi URL: pastikan req.url selalu mulai dengan /api
// kecuali untuk file statis yang akan di-handle express.static
app.use((req, res, next) => {
  const isStatic = /\.(css|js|png|jpg|jpeg|svg|ico|webp|woff2?|ttf|map)$/i.test(req.url);
  const hasApiPrefix = req.url.startsWith('/api') || req.url === '/api';

  if (!isStatic && !hasApiPrefix) {
    req.url = '/api' + (req.url.startsWith('/') ? req.url : '/' + req.url);
    req.originalUrl = req.url;
  }
  next();
});

module.exports = app;