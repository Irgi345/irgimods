'use strict';

const app = require('../server');

// Tidak perlu middleware normalisasi URL yang rumit.
// Vercel sudah menangani routing statis vs dinamis.
module.exports = app;
