'use strict';

const app = require('../server');

app.use((req, res, next) => {
  const original =
    req.headers['x-original-url'] ||
    req.headers['x-forwarded-uri'] ||
    req.headers['x-vercel-original-path'];

  if (typeof original === 'string' && original.startsWith('/api') && req.url !== original) {
    req.url = original;
    req.originalUrl = original;
  }

  if (req.url === '/api/index.js' || req.url === '/index.js') {
    req.url = '/api/health';
    req.originalUrl = '/api/health';
  }

  next();
});

'use strict';

module.exports = require('../server');
