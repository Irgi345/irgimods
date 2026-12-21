'use strict';
const app = require('../server');

app.use((req, res, next) => {
  if (!req.url.startsWith('/api')) {
    req.url = '/api' + (req.url.startsWith('/') ? req.url : '/' + req.url);
    req.originalUrl = req.url;
  }
  next();
});

module.exports = app;