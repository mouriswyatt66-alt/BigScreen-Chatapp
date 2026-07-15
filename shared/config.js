const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const SECRETS_FILE = path.join(ROOT, '.secrets.json');
const LOG_DIR = path.join(ROOT, 'logs');
const DATA_DIR = path.join(ROOT, 'data');

function loadEnvFile() {
  if (!fs.existsSync(ENV_FILE)) return;
  const raw = fs.readFileSync(ENV_FILE, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function randomSecret(bytes) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function ensureDirs() {
  for (const dir of [LOG_DIR, DATA_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function ensureSecrets() {
  ensureDirs();
  let stored = {};
  if (fs.existsSync(SECRETS_FILE)) {
    try {
      stored = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
    } catch (err) {
      stored = {};
    }
  }

  const resolved = {
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || stored.JWT_ACCESS_SECRET || randomSecret(48),
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || stored.JWT_REFRESH_SECRET || randomSecret(48),
    INTERNAL_SECRET: process.env.INTERNAL_SECRET || stored.INTERNAL_SECRET || randomSecret(32),
    ADMIN_SECRET: process.env.ADMIN_SECRET || stored.ADMIN_SECRET || randomSecret(24),
    AI_USAGE_SECRET: process.env.AI_USAGE_SECRET || stored.AI_USAGE_SECRET || randomSecret(24)
  };

  const changed = Object.keys(resolved).some((key) => stored[key] !== resolved[key]);
  if (changed || !fs.existsSync(SECRETS_FILE)) {
    const tmp = SECRETS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(resolved, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SECRETS_FILE);
  }

  for (const [key, value] of Object.entries(resolved)) {
    process.env[key] = value;
  }
  return resolved;
}

loadEnvFile();
const secrets = ensureSecrets();

function num(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

const config = {
  root: ROOT,
  logDir: LOG_DIR,
  dataDir: DATA_DIR,
  secretsFile: SECRETS_FILE,
  appName: process.env.APP_NAME || 'Working In BigScreen Chatapp',
  nodeEnv: process.env.NODE_ENV || 'production',

  backendHost: process.env.BACKEND_HOST || '0.0.0.0',
  backendPort: num(process.env.BACKEND_PORT, 8080),

  websocketHost: process.env.WEBSOCKET_HOST || '0.0.0.0',
  websocketPort: num(process.env.WEBSOCKET_PORT, 8081),

  loggerHost: process.env.LOGGER_HOST || '127.0.0.1',
  loggerPort: num(process.env.LOGGER_PORT, 8090),

  publicOrigin: process.env.PUBLIC_ORIGIN || 'http://localhost:8080',
  publicWebsocketUrl: process.env.PUBLIC_WEBSOCKET_URL || 'ws://localhost:8081',

  cookieSecure: bool(process.env.COOKIE_SECURE, false),
  cookieSameSite: process.env.COOKIE_SAMESITE || 'lax',

  accessTokenTtl: num(process.env.ACCESS_TOKEN_TTL_SECONDS, 900),
  refreshTokenTtl: num(process.env.REFRESH_TOKEN_TTL_SECONDS, 2592000),

  openLoggerOnStart: bool(process.env.OPEN_LOGGER_ON_START, true),
  maintenanceMode: bool(process.env.MAINTENANCE_MODE, false),

  databaseFile: path.join(DATA_DIR, 'Working In BigScreen Chatapp.db'),

  jwtAccessSecret: secrets.JWT_ACCESS_SECRET,
  jwtRefreshSecret: secrets.JWT_REFRESH_SECRET,
  internalSecret: secrets.INTERNAL_SECRET,
  adminSecret: secrets.ADMIN_SECRET,
  aiUsageSecret: secrets.AI_USAGE_SECRET
};

module.exports = config;
