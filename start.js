const { spawn } = require('child_process');
const path = require('path');
const config = require('./shared/config');
const { createLogger } = require('./shared/logger');

const log = createLogger('orchestrator');
const appUrl = config.publicOrigin;
const loggerUrl = `http://${config.loggerHost}:${config.loggerPort}`;

function banner() {
  const line = '='.repeat(64);
  process.stdout.write('\n' + line + '\n');
  process.stdout.write(`  ${config.appName}\n`);
  process.stdout.write(line + '\n');
  process.stdout.write(`  Chat app:     ${appUrl}\n`);
  process.stdout.write(`  WebSocket:    ${config.publicWebsocketUrl}\n`);
  process.stdout.write(`  Live logs:    ${loggerUrl}\n`);
  process.stdout.write(line + '\n');
  process.stdout.write('  ADMIN SECRET KEY (keep private):\n');
  process.stdout.write(`  ${config.adminSecret}\n`);
  process.stdout.write('  The first account you register becomes an administrator.\n');
  process.stdout.write(line + '\n\n');
}

function launch(name, file) {
  const child = spawn(process.execPath, [file], {
    cwd: config.root,
    stdio: 'inherit',
    env: process.env
  });
  child.on('exit', (code, signal) => {
    log.error('service_exited', { name, code, signal });
    if (!shuttingDown) {
      log.warn('restarting_service', { name });
      setTimeout(() => launch(name, file), 2000);
    }
  });
  return child;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) {
    log.warn('open_browser_failed', { error: err.message });
  }
}

let shuttingDown = false;
const children = [];

banner();
log.info('Starting all services', { root: config.root });

children.push(launch('backend', path.join('backend', 'server.js')));
children.push(launch('websocket', path.join('websocket', 'server.js')));
children.push(launch('logger', path.join('logger', 'server.js')));

setTimeout(() => {
  if (config.openLoggerOnStart) openBrowser(loggerUrl);
  openBrowser(appUrl);
}, 1800);

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log.warn('Shutting down all services');
  for (const child of children) {
    try { child.kill(); } catch (err) { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
