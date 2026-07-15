const fs = require('fs');
const path = require('path');
const config = require('./config');

const LOG_FILE = path.join(config.logDir, 'app.log');
const MAX_BYTES = 10 * 1024 * 1024;

if (!fs.existsSync(config.logDir)) fs.mkdirSync(config.logDir, { recursive: true });

let stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });

function rotateIfNeeded() {
  try {
    const stats = fs.statSync(LOG_FILE);
    if (stats.size < MAX_BYTES) return;
    stream.end();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(LOG_FILE, path.join(config.logDir, `app-${stamp}.log`));
    stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  } catch (err) {
    stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  }
}

function write(service, level, message, meta) {
  rotateIfNeeded();
  const entry = {
    ts: new Date().toISOString(),
    service,
    level,
    message,
    meta: meta || {}
  };
  const line = JSON.stringify(entry);
  stream.write(line + '\n');
  const consoleLine = `[${entry.ts}] [${service}] [${level.toUpperCase()}] ${message}`;
  if (level === 'error') process.stderr.write(consoleLine + '\n');
  else process.stdout.write(consoleLine + '\n');
}

function createLogger(service) {
  return {
    debug: (message, meta) => write(service, 'debug', message, meta),
    info: (message, meta) => write(service, 'info', message, meta),
    warn: (message, meta) => write(service, 'warn', message, meta),
    error: (message, meta) => write(service, 'error', message, meta),
    audit: (message, meta) => write(service, 'audit', message, meta),
    token: (message, meta) => write(service, 'token', message, meta),
    file: LOG_FILE
  };
}

module.exports = { createLogger, LOG_FILE };
