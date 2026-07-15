const http = require('http');
const config = require('../../shared/config');
const { createLogger } = require('../../shared/logger');

const log = createLogger('backend');

function post(pathName, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: config.websocketPort,
        path: pathName,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'x-internal-secret': config.internalSecret
        }
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      }
    );
    req.on('error', (err) => {
      log.warn('Realtime bridge unreachable', { error: err.message });
      resolve();
    });
    req.write(data);
    req.end();
  });
}

function broadcast(event) {
  return post('/internal/broadcast', event);
}

module.exports = { broadcast };
