'use strict';

/**
 * El puente de apertura tiene que soltar solo las conexiones que no terminan
 * y tiene que negar las que pasen el tope. Estos tests describen ese
 * comportamiento: fallan mientras un pedido incompleto quede colgado para
 * siempre o mientras no haya tope.
 *
 * Plazos que tiene que cumplir createBridgeServer (y hacer cumplir de verdad,
 * no solo anunciarlos):
 * - headersTimeout entre 1 y 10 s. Un encabezado incompleto, aunque el
 *   cliente gotee bytes, se cierra antes de 18 s. El control de Node corre
 *   cada connectionsCheckingInterval (30 s si nadie lo cambia); ese intervalo
 *   tiene que ser más corto que el plazo, si no el socket sigue abierto.
 * - requestTimeout entre 1 y 30 s, y mayor o igual que headersTimeout. Un
 *   cuerpo que no termina se cierra antes de 45 s aunque sigan llegando bytes.
 * - timeout del socket entre 1 y 30 s.
 * - maxConnections entero entre 1 y 64. La conexión que supera el tope se
 *   cierra y no queda contada.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createBridgeServer } = require('./programa-apertura-internet');

const HEADER_LIMIT_MS = 10_000;
const REQUEST_LIMIT_MS = 30_000;
const SOCKET_LIMIT_MS = 30_000;
const HEADER_DEADLINE_MS = 18_000;
const REQUEST_DEADLINE_MS = 45_000;
const MAX_CAP = 64;
const PLACEHOLDER_SECRET = 'placeholder-not-a-real-secret';

const bridgeSettings = () => ({
  secret: PLACEHOLDER_SECRET,
  secretSource: 'env',
  allowedTargets: new Set(['127.0.0.1:9']),
  sr201Host: '127.0.0.1',
  sr201Port: 9,
  nativeTimer: false,
  host: '127.0.0.1',
  port: 0
});

const assertTimeoutBudget = (server) => {
  assert.equal(Number.isInteger(server.headersTimeout), true);
  assert.ok(
    server.headersTimeout >= 1 && server.headersTimeout <= HEADER_LIMIT_MS,
    `headersTimeout tiene que estar entre 1 y ${HEADER_LIMIT_MS} ms`
  );
  assert.equal(Number.isInteger(server.requestTimeout), true);
  assert.ok(
    server.requestTimeout >= 1 && server.requestTimeout <= REQUEST_LIMIT_MS,
    `requestTimeout tiene que estar entre 1 y ${REQUEST_LIMIT_MS} ms`
  );
  assert.ok(
    server.headersTimeout <= server.requestTimeout,
    'headersTimeout no puede ser mayor que requestTimeout'
  );
  assert.equal(Number.isInteger(server.timeout), true);
  assert.ok(
    server.timeout >= 1 && server.timeout <= SOCKET_LIMIT_MS,
    `el timeout del socket tiene que estar entre 1 y ${SOCKET_LIMIT_MS} ms`
  );
};

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address()));
});

const connect = (port) => new Promise((resolve, reject) => {
  const sock = net.connect(port, '127.0.0.1');
  const timer = setTimeout(() => {
    sock.destroy();
    reject(new Error('timeout de conexión'));
  }, 2000);
  sock.once('connect', () => {
    clearTimeout(timer);
    sock.on('error', () => {});
    resolve(sock);
  });
  sock.once('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
});

const closedWithin = (sock, ms) => {
  if (sock.destroyed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    sock.once('close', done);
    sock.once('end', done);
    sock.once('error', done);
  });
};

const stop = async (server, sockets) => {
  for (const sock of sockets) sock.destroy();
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  if (server.listening) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
};

const pulse = (port) => new Promise((resolve) => {
  const body = '{}';
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/pulse',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    },
    timeout: 2000
  }, (res) => {
    res.resume();
    resolve({ ok: true, statusCode: res.statusCode });
  });
  req.on('error', (err) => resolve({ ok: false, error: err.code || err.message }));
  req.on('timeout', () => {
    req.destroy();
    resolve({ ok: false, error: 'timeout' });
  });
  req.end(body);
});

const runLimitedChild = () => new Promise((resolve, reject) => {
  const child = spawn('bash', [
    '-c',
    'ulimit -n 48 && exec "$@"',
    'bash',
    process.execPath,
    __filename
  ], {
    cwd: path.dirname(__filename),
    env: { ...process.env, BRIDGE_LIMIT_CHILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  let buf = '';
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.kill('SIGKILL');
    reject(new Error(`el puente limitado no anunció el puerto. ${stderr}`));
  }, 5000);
  const finish = (err, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    child.off('exit', onExit);
    if (err) {
      child.kill('SIGKILL');
      reject(err);
      return;
    }
    resolve(value);
  };
  const onExit = (code) => {
    finish(new Error(`el puente limitado terminó (${code}). ${stderr}`));
  };
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.on('exit', onExit);
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const idx = buf.indexOf('\n');
    if (idx < 0) return;
    try {
      const port = JSON.parse(buf.slice(0, idx)).port;
      finish(null, { child, port });
    } catch (err) {
      finish(err);
    }
  });
});

if (process.env.BRIDGE_LIMIT_CHILD === '1') {
  const server = createBridgeServer(bridgeSettings());
  server.on('error', () => {});
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
  });
} else {
  describe('puente de apertura: plazos y tope de conexiones', () => {
    it('anuncia plazos finitos y un tope de conexiones', () => {
      const server = createBridgeServer(bridgeSettings());
      try {
        assertTimeoutBudget(server);
        assert.equal(Number.isInteger(server.maxConnections), true);
        assert.ok(
          server.maxConnections >= 1 && server.maxConnections <= MAX_CAP,
          `maxConnections tiene que ser un entero entre 1 y ${MAX_CAP}`
        );
      } finally {
        server.close();
      }
    });

    it('cierra un encabezado incompleto aunque el cliente gotee bytes', { timeout: 30_000 }, async () => {
      const server = createBridgeServer(bridgeSettings());
      const address = await listen(server);
      const sock = await connect(address.port);
      sock.write('POST /pulse HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hold: ');
      const drip = setInterval(() => {
        if (!sock.destroyed) sock.write('a');
      }, 2000);
      try {
        const closed = await closedWithin(sock, HEADER_DEADLINE_MS);
        assert.equal(
          closed,
          true,
          'el puente retuvo la conexión: los encabezados nunca se completaron y el cliente siguió goteando'
        );
      } finally {
        clearInterval(drip);
        await stop(server, [sock]);
      }
    });

    it('cierra un cuerpo de /pulse que no termina aunque el cliente gotee bytes', { timeout: 60_000 }, async () => {
      const server = createBridgeServer(bridgeSettings());
      const address = await listen(server);
      const sock = await connect(address.port);
      sock.write([
        'POST /pulse HTTP/1.1',
        'Host: 127.0.0.1',
        'Content-Type: application/json',
        'Content-Length: 100000',
        '',
        'x'
      ].join('\r\n'));
      const drip = setInterval(() => {
        if (!sock.destroyed) sock.write('b');
      }, 3000);
      try {
        const closed = await closedWithin(sock, REQUEST_DEADLINE_MS);
        assert.equal(
          closed,
          true,
          'el puente retuvo POST /pulse: el cuerpo no terminó y el cliente siguió goteando'
        );
      } finally {
        clearInterval(drip);
        await stop(server, [sock]);
      }
    });

    it('rechaza la conexión que supera el tope', async () => {
      const server = createBridgeServer(bridgeSettings());
      assert.equal(Number.isInteger(server.maxConnections), true);
      assert.ok(server.maxConnections >= 1 && server.maxConnections <= MAX_CAP);
      const address = await listen(server);
      const held = [];
      let extra = null;
      try {
        for (let i = 0; i < server.maxConnections; i += 1) {
          const sock = await connect(address.port);
          sock.write('POST /pulse HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hold: ');
          held.push(sock);
        }
        extra = await connect(address.port);
        const dropped = await closedWithin(extra, 1000);
        assert.equal(dropped, true, 'la conexión por encima del tope siguió abierta');
        const count = await new Promise((resolve, reject) => {
          server.getConnections((err, n) => (err ? reject(err) : resolve(n)));
        });
        assert.ok(count <= server.maxConnections, `quedaron ${count} conexiones con tope ${server.maxConnections}`);
      } finally {
        await stop(server, extra ? held.concat(extra) : held);
      }
    });

    it('vuelve a atender POST /pulse después de un aluvión de encabezados incompletos', { timeout: 40_000 }, async () => {
      const started = await runLimitedChild();
      const sockets = [];
      try {
        for (let i = 0; i < 40; i += 1) {
          try {
            const sock = await connect(started.port);
            sock.write('POST /pulse HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hold: ');
            sockets.push(sock);
          } catch (_err) {
            break;
          }
        }
        const blocked = await pulse(started.port);
        assert.ok(sockets.length > 0, 'no se pudo abrir ni una conexión contra el puente');
        assert.equal(
          blocked.ok,
          false,
          'el aluvión no llegó a dejar a POST /pulse sin respuesta'
        );
        await new Promise((resolve) => setTimeout(resolve, HEADER_DEADLINE_MS));
        const still = sockets.filter((sock) => !sock.destroyed).length;
        const later = await pulse(started.port);
        assert.equal(
          later.ok,
          true,
          `POST /pulse no obtuvo respuesta (${later.error || later.statusCode}); seguían abiertas ${still} conexiones`
        );
        assert.equal(later.statusCode, 401);
        assert.equal(still, 0, `el puente siguió reteniendo ${still} conexiones con encabezados incompletos`);
      } finally {
        for (const sock of sockets) sock.destroy();
        started.child.kill('SIGKILL');
      }
    });
  });
}
