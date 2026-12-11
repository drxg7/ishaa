'use strict';

const { start } = require('./src/index');

start().catch((error) => {
  console.error('[Startup] Fatal initialization error:', error);
  process.exitCode = 1;
});
