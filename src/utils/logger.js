'use strict';

/**
 * Tiny timestamped console logger.
 *
 * Usage:
 *   const logger = require('./utils/logger');
 *   logger.info('Bot ready');
 *   logger.error('Request failed', err);
 */

function timestamp() {
  return new Date().toISOString();
}

function format(level, args) {
  return [`[${timestamp()}] [${level}]`, ...args];
}

const logger = {
  info(...args) {
    console.log(...format('INFO', args));
  },

  warn(...args) {
    console.warn(...format('WARN', args));
  },

  error(...args) {
    console.error(...format('ERROR', args));
  },

  debug(...args) {
    console.debug(...format('DEBUG', args));
  },
};

module.exports = logger;
