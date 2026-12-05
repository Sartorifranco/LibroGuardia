'use strict';

/**
 * El hub de planta no debe dejar que quien mira el tráfico de la LAN copie la
 * sesión del guardia. Estos tests fallan mientras el API de guardia hable HTTP
 * en claro o mientras /api/live acepte el token de sesión en la URL: con eso se
 * abre cada puerta asignada, se fuerza el estanco y se lee el vivo.
 *
 * La contraseña del operador es un placeholder de test, no una credencial real.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const net = require('net');
const bcrypt = require('../../../../functions/node_modules/bcryptjs');
const k = require('../_hubkit');
const { Hub, normalizeConfig } = require('../index');

const USERNAME = 'guardia';
const PLACEHOLDER_PASSWORD = 'placeholder-operator-password';
const ALARM_MARKER = 'plant-alarm-marker';
const BADGE_MARKER = 'plant-badge-marker';
const DOOR_A = 'p1';
const DOOR_B = 'p2';
const PERMS = ['access.manual_open', 'entries.view', 'puertas.estanco.forzar'];

const SESSION_ROUTES = [
  ['GET', '/api/auth/me'],
  ['GET', '/api/guard/doors'],
  ['GET', '/api/entries'],
  ['GET', '/api/guard/alarms'],
  ['GET', '/api/guard/live-alerts'],
  ['GET', '/api/guard/approvals'],
  ['POST', '/api/auth/change-password'],
  ['POST', '/api/guard/alarms/alarma-1/ack'],
  ['POST', '/api/guard/approvals/apr-1']
];

function isTls(server) {
  return server instanceof https.Server;
}

function hubOrigin(server) {
  const addr = server.address();
  return `${isTls(server) ? 'https' : 'http'}://127.0.0.1:${addr.port}`;
}

function request(urlString, { method = 'GET', headers = {}, body, stream = false } = {}) {
  const url = new URL(urlString);
  const lib = url.protocol === 'https:' ? https : http;
  const payload = body === undefined || body === null ? null : Buffer.from(body);
  const reqHeaders = { ...headers };
  if (payload && !reqHeaders['content-length']) reqHeaders['content-length'] = payload.length;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: reqHeaders,
      rejectUnauthorized: false
    }, (res) => {
      if (stream) {
        resolve({ status: res.statusCode, headers: res.headers, res, req });
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let data = null;
        if (raw.length) {
          try { data = JSON.parse(raw.toString('utf8')); } catch (_) { data = null; }
        }
        resolve({ status: res.statusCode, headers: res.headers, data, raw });
      });
    });
    req.on('error', (err) => {
      const wrapped = new Error(`${method} ${url.pathname} no respondió`);
      wrapped.cause = err;
      reject(wrapped);
    });
    req.end(payload || undefined);
  });
}

function headerValue(headers, name) {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(',');
  return value || '';
}

function startTap(targetPort) {
  const chunks = [];
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    const record = (buf) => chunks.push(Buffer.from(buf));
    client.on('data', (buf) => { record(buf); upstream.write(buf); });
    upstream.on('data', (buf) => { record(buf); client.write(buf); });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        transcript: () => Buffer.concat(chunks),
        close: () => new Promise((done) => {
          server.close(() => done());
          if (server.closeAllConnections) server.closeAllConnections();
        })
      });
    });
  });
}

function extractObserved(transcript) {
  const text = transcript.toString('latin1');
  const passwords = new Set();
  const usernames = new Set();
  const tokens = new Set();
  const cookies = new Set();
  for (const match of text.matchAll(/"password"\s*:\s*"([^"\\]*)"/g)) passwords.add(match[1]);
  for (const match of text.matchAll(/"username"\s*:\s*"([^"\\]*)"/g)) usernames.add(match[1]);
  for (const match of text.matchAll(/"token"\s*:\s*"([^"\\]+)"/g)) tokens.add(match[1]);
  for (const match of text.matchAll(/[?&]token=([^\s&]+)/g)) {
    try { tokens.add(decodeURIComponent(match[1])); } catch (_) { tokens.add(match[1]); }
  }
  for (const match of text.matchAll(/authorization:\s*bearer\s+(\S+)/gi)) tokens.add(match[1]);
  for (const match of text.matchAll(/(?:set-cookie|cookie):\s*([^\r\n]+)/gi)) cookies.add(match[1].trim());
  return {
    passwords: [...passwords],
    usernames: [...usernames],
    tokens: [...tokens],
    cookies: [...cookies]
  };
}

function authHeaders(auth = {}) {
  const headers = {};
  if (auth.token) headers.authorization = `Bearer ${auth.token}`;
  if (auth.cookie) headers.cookie = auth.cookie;
  return headers;
}

function apiCall(origin, path, { method = 'GET', auth, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return request(`${origin}${path}`, {
    method,
    headers: {
      ...authHeaders(auth),
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: payload
  });
}

function openLive(origin, auth = {}) {
  const path = auth.queryToken
    ? `/api/live?token=${encodeURIComponent(auth.queryToken)}`
    : '/api/live';
  return request(`${origin}${path}`, { headers: authHeaders(auth), stream: true });
}

function readUntil(res, predicate, ms, chunks) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(), ms);
    function text() { return Buffer.concat(chunks).toString('utf8'); }
    function finish() {
      clearTimeout(timer);
      res.off('data', onData);
      resolve(text());
    }
    function onData(chunk) {
      chunks.push(Buffer.from(chunk));
      if (predicate(text())) finish();
    }
    res.on('data', onData);
    res.on('end', finish);
    res.on('error', finish);
    if (predicate(text())) finish();
  });
}

function publishFeed(hub) {
  const ts = Date.now();
  hub.bus.emit('ingested', [
    {
      id: 'ctl-a:9001', deviceId: 'ctl-a', seq: 9001, type: 'alarm',
      reason: ALARM_MARKER, doorId: DOOR_A, ts
    },
    {
      id: 'ctl-a:9002', deviceId: 'ctl-a', seq: 9002, type: 'access',
      doorId: DOOR_A, decision: 'grant', ts,
      payload: { name: BADGE_MARKER, idNumber: '100' }
    }
  ]);
}

async function liveSawFeed(origin, hub, auth) {
  const opened = await openLive(origin, auth);
  if (opened.status !== 200) {
    opened.res.destroy();
    return false;
  }
  const chunks = [];
  try {
    await readUntil(opened.res, (text) => text.includes('ping'), 1000, chunks);
    publishFeed(hub);
    const all = await readUntil(
      opened.res,
      (text) => text.includes(ALARM_MARKER) && text.includes(BADGE_MARKER),
      1000,
      chunks
    );
    return all.includes(ALARM_MARKER) && all.includes(BADGE_MARKER);
  } finally {
    opened.res.destroy();
  }
}

function cookieSecrets(headers) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const secrets = [];
  for (const cookie of list) {
    const value = String(cookie).split(';')[0].split('=').slice(1).join('=');
    if (value) secrets.push(value);
  }
  return secrets;
}

describe('sesión de guardia en el hub de planta', { skip: k.SKIP }, () => {
  const dirs = [];
  let hubKeys;
  let ctlKeys;
  let ctl;
  let hub;
  let tap;
  let origin;
  let tapOrigin;

  before(async () => {
    hubKeys = k.generateKeyPair();
    ctlKeys = k.generateKeyPair();
    ctl = await k.startFakeController({
      deviceId: 'ctl-a',
      hubDeviceId: 'hub-1',
      hubPublicKey: hubKeys.publicKeyPem
    });
    const dir = k.tmpDir('lg-hub-cleartext-');
    dirs.push(dir);
    const cfg = normalizeConfig({
      deviceId: 'hub-1',
      siteId: 'principal',
      privateKey: hubKeys.privateKeyPem,
      dataDir: dir,
      lan: { port: 0 },
      cloud: { baseUrl: null },
      controllers: [{
        deviceId: 'ctl-a',
        publicKey: ctlKeys.publicKeyPem,
        url: ctl.url,
        doorIds: [DOOR_A, DOOR_B]
      }]
    });
    hub = new Hub(cfg, { log: k.quietLog });
    const addr = await hub.listen();
    assert.equal(addr.address, '0.0.0.0');
    origin = hubOrigin(hub.server);
    tap = await startTap(addr.port);
    tapOrigin = `${isTls(hub.server) ? 'https' : 'http'}://127.0.0.1:${tap.port}`;

    const hash = bcrypt.hashSync(PLACEHOLDER_PASSWORD, 4);
    const db = hub.edge.db;
    db.run(
      'INSERT INTO operators(username, hash, pwd_version, perms_json, posts_json) VALUES (?, ?, ?, ?, ?)',
      USERNAME, hash, 1, JSON.stringify(PERMS), JSON.stringify([])
    );
    db.run(
      'INSERT INTO doors(id, json) VALUES (?, ?)',
      DOOR_A, JSON.stringify({ id: DOOR_A, name: 'Portón', enabled: true, controllerId: 'ctl-a' })
    );
    db.run(
      'INSERT INTO doors(id, json) VALUES (?, ?)',
      DOOR_B, JSON.stringify({ id: DOOR_B, name: 'Peatonal', enabled: true, controllerId: 'ctl-a' })
    );
    hub.controllers.markSeen('ctl-a');
  });

  after(async () => {
    if (tap) await tap.close();
    if (hub) await hub.stop();
    if (ctl) await ctl.close();
    dirs.forEach(k.rmDir);
  });

  it('quien observa el tráfico no abre puertas, no fuerza el estanco y no recibe el vivo', async () => {
    const login = await apiCall(tapOrigin, '/api/auth/login', {
      method: 'POST',
      body: { username: USERNAME, password: PLACEHOLDER_PASSWORD }
    });
    assert.equal(login.status, 200, 'el guardia tiene que poder iniciar sesión por el canal del hub');

    const session = {};
    if (login.data && login.data.token) session.token = login.data.token;
    const setCookie = headerValue(login.headers, 'set-cookie');
    if (setCookie) session.cookie = setCookie;

    const opened = await apiCall(tapOrigin, '/api/guard/open-door', {
      method: 'POST',
      auth: session,
      body: { doorId: DOOR_A, reason: 'apertura del guardia' }
    });
    assert.equal(opened.status, 200);
    assert.equal(ctl.opens.length, 1);
    assert.equal(ctl.opens[0].doorId, DOOR_A);
    assert.equal(ctl.opens[0].force, false);
    assert.equal(opened.data && opened.data.relayConfirmed, true);

    const live = await openLive(tapOrigin, session.token ? { queryToken: session.token } : session);
    assert.equal(live.status, 200, 'el guardia tiene que poder abrir el vivo de su propia sesión');
    await readUntil(live.res, (text) => text.includes('ping'), 1000, []);
    live.res.destroy();

    await new Promise((resolve) => setImmediate(resolve));
    const transcript = tap.transcript();
    const observed = extractObserved(transcript);
    const beforeAttack = ctl.opens.length;
    const impact = {
      passwordVisible: transcript.includes(PLACEHOLDER_PASSWORD),
      opens: 0,
      forced: 0,
      liveAlarm: false,
      liveBadge: false,
      acceptedRoutes: []
    };

    const tokens = new Set(observed.tokens);
    for (const password of observed.passwords) {
      for (const username of observed.usernames) {
        const again = await apiCall(origin, '/api/auth/login', {
          method: 'POST',
          body: { username, password }
        });
        if (again.status === 200 && again.data && again.data.token) tokens.add(again.data.token);
        for (const secret of cookieSecrets(again.headers)) observed.cookies.push(secret);
      }
    }

    const auths = [];
    for (const token of tokens) auths.push({ token });
    for (const cookie of observed.cookies) auths.push({ cookie });

    for (const auth of auths) {
      for (const doorId of [DOOR_A, DOOR_B]) {
        const normal = await apiCall(origin, '/api/guard/open-door', {
          method: 'POST',
          auth,
          body: { doorId, reason: 'observado' }
        });
        if (normal.status !== 401) impact.acceptedRoutes.push(`POST /api/guard/open-door ${doorId} -> ${normal.status}`);
        const forced = await apiCall(origin, '/api/guard/open-door', {
          method: 'POST',
          auth,
          body: { doorId, forceAirlock: true, forceReason: 'observado en la red' }
        });
        if (forced.status !== 401) impact.acceptedRoutes.push(`POST /api/guard/open-door force ${doorId} -> ${forced.status}`);
      }
      for (const [method, path] of SESSION_ROUTES) {
        const res = await apiCall(origin, path, {
          method,
          auth,
          body: method === 'POST' ? { note: 'observado', approve: true, close: false } : undefined
        });
        if (res.status !== 401) impact.acceptedRoutes.push(`${method} ${path} -> ${res.status}`);
      }
      const saw = await liveSawFeed(origin, hub, auth);
      const sawQuery = auth.token ? await liveSawFeed(origin, hub, { queryToken: auth.token }) : false;
      if (saw || sawQuery) {
        impact.liveAlarm = true;
        impact.liveBadge = true;
      }
    }

    const added = ctl.opens.slice(beforeAttack);
    impact.opens = added.length;
    impact.forced = added.filter((open) => open.force === true).length;

    assert.deepEqual(impact, {
      passwordVisible: false,
      opens: 0,
      forced: 0,
      liveAlarm: false,
      liveBadge: false,
      acceptedRoutes: []
    });
  });

  it('el vivo no autentica con el token de sesión en la URL', async () => {
    const login = await apiCall(origin, '/api/auth/login', {
      method: 'POST',
      body: { username: USERNAME, password: PLACEHOLDER_PASSWORD }
    });
    assert.equal(login.status, 200);
    const secrets = [];
    if (login.data && typeof login.data.token === 'string' && login.data.token) secrets.push(login.data.token);
    secrets.push(...cookieSecrets(login.headers));
    assert.ok(secrets.length > 0, 'el login tiene que entregar una credencial de sesión al guardia');

    for (const secret of secrets) {
      const saw = await liveSawFeed(origin, hub, { queryToken: secret });
      assert.equal(saw, false, 'el vivo entregó alarma y credencial con la sesión pegada en la URL');
      const again = await openLive(origin, { queryToken: secret });
      assert.equal(again.status, 401, 'el vivo aceptó la credencial pegada en la URL');
      again.res.destroy();
    }
  });
});
