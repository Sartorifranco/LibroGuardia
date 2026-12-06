'use strict';

/**
 * La lista de dominios que pueden invitar visitas se cachea por proceso.
 * Guardar la configuración refresca solo el proceso que atendió el guardado.
 * Otro proceso que ya había leído la lista vieja sigue autorizando visitas
 * y emitiendo un pase que la puerta acepta.
 *
 * Estos tests tienen que fallar mientras ese cache no se invalide para todos
 * los procesos, y pasar cuando cada alta o edición lea la lista vigente
 * (la que quedó en settings/visitas) antes de escribir la visita.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const { decide } = require('../lib/accessEngine/decide');
const { createMemorySnapshot } = require('../lib/accessEngine/memorySnapshot');
const build = require('../lib/siteCompiler/build');
const {
  createMemoryDb,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET,
  FieldValue,
  Timestamp
} = require('./helpers/routeHarness');

const FUNCTIONS_DIR = path.resolve(__dirname, '..');
const FIRESTORE_FILE = path.join(FUNCTIONS_DIR, 'firestore.js');
const REMOVED = 'removido.example';
const KEPT = 'queda.example';
const VISIT_ISO = '2026-12-06T15:00:00-03:00';
const VISIT_AT = Date.parse(VISIT_ISO);
const OLD_PASS = `MSSV1.${'AB'.repeat(16)}`;

const user = (username, role, extra = {}) => ({
  username,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  empresaId: 'emp1',
  email: username.includes('@') ? username : null,
  emailVerified: true,
  ...extra
});

const visitBody = (extra = {}) => ({
  nombreVisitante: 'Ana Gomez',
  dniVisitante: '28999888',
  destinoId: 'd1',
  fechaHoraEsperada: VISIT_ISO,
  motivo: 'reunion',
  ...extra
});

const requestBody = () => ({
  tipo: 'visita',
  name: 'Ana Gomez',
  dni: '28999888',
  motivo: 'reunion',
  desde: VISIT_ISO,
  hasta: '2026-12-06T18:00:00-03:00',
  destinoId: 'd1',
  empresaId: 'emp1'
});

/**
 * Carga un grafo de módulos propio (otro proceso): el cache de visitasSettings
 * no se comparte. Firestore sí, es el mismo objeto.
 */
const loadProcess = (firestoreExports) => {
  const modules = new Map();

  const load = (filename) => {
    const cached = modules.get(filename);
    if (cached) return cached.exports;
    const mod = {
      exports: {},
      filename,
      id: filename,
      loaded: false,
      paths: Module._nodeModulePaths(path.dirname(filename))
    };
    modules.set(filename, mod);
    const src = fs.readFileSync(filename, 'utf8');
    const compiled = vm.runInThisContext(Module.wrap(src), { filename });
    const localRequire = (request) => {
      const resolved = Module._resolveFilename(request, mod);
      if (resolved === FIRESTORE_FILE) return firestoreExports;
      if (!resolved.startsWith(FUNCTIONS_DIR) || resolved.includes(`${path.sep}node_modules${path.sep}`)) {
        return require(resolved);
      }
      if (resolved.endsWith('.json')) return JSON.parse(fs.readFileSync(resolved, 'utf8'));
      return load(resolved);
    };
    compiled(mod.exports, localRequire, mod, filename, path.dirname(filename));
    mod.loaded = true;
    return mod.exports;
  };

  return {
    load(rel) {
      return load(path.join(FUNCTIONS_DIR, rel));
    }
  };
};

const withIsoInstants = (payload) => {
  if (!payload || typeof payload !== 'object') return payload;
  const out = Array.isArray(payload) ? payload.slice() : { ...payload };
  Object.entries(out).forEach(([key, value]) => {
    if (value && typeof value.toDate === 'function') out[key] = value.toDate().toISOString();
  });
  return out;
};

const instrument = (db) => {
  const events = [];
  const orig = db.collection.bind(db);
  db.collection = (name) => {
    const col = orig(name);
    if (name !== 'visitas' && name !== 'accessRequests') return col;
    const wrapRef = (ref) => ({
      ...ref,
      async set(payload, opts) {
        events.push({
          name,
          id: ref.id,
          op: 'set',
          estado: payload && payload.estado,
          passCode: Boolean(payload && payload.passCode)
        });
        return ref.set(withIsoInstants(payload), opts);
      },
      async update(payload) {
        events.push({ name, id: ref.id, op: 'update', estado: payload && payload.estado });
        return ref.update(payload);
      }
    });
    return {
      ...col,
      doc(id) { return wrapRef(col.doc(id)); },
      async add(payload) {
        const ref = await col.add(payload);
        events.push({
          name,
          id: ref.id,
          op: 'add',
          estado: payload && payload.estado,
          passCode: Boolean(payload && payload.passCode)
        });
        return ref;
      }
    };
  };
  return events;
};

const listen = async (routers) => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  routers.forEach((router) => app.use(router));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const request = async (method, urlPath, { token, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, body: json, text };
  };
  const close = () => new Promise((resolve) => server.close(resolve));
  return { request, close };
};

/** La misma decisión que toma el controlador de la puerta con el QR del pase. */
const doorDecision = (visita) => {
  const { pass, revoked } = build.buildPass({ ...visita, id: visita.id }, { key: null });
  if (!pass) return { decision: 'deny', reason: 'sin_pase', revoked };
  const snap = createMemorySnapshot({
    doors: {
      doors: [{
        id: 'p1',
        sides: {
          in: { zoneFrom: 'exterior', zoneTo: 'planta' },
          out: { zoneFrom: 'planta', zoneTo: 'exterior' }
        }
      }]
    },
    passes: { passes: [pass] }
  });
  const decision = decide({
    snap,
    credential: { type: 'qr', value: String(visita.passCode || '') },
    doorId: 'p1',
    side: 'in',
    at: VISIT_AT,
    state: { clockTrusted: true }
  });
  return { ...decision, passId: pass.id };
};

describe('lista de anfitriones vieja en otro proceso', () => {
  let mem;
  let events;
  let stale;
  let saver;
  let cold;
  let settingsStale;
  const tok = (id, role) => signTestToken({ id, role });

  before(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.SITE_COMPILER_AUTOCOMPILE = '0';
    mem = createMemoryDb({
      roles: defaultRoleDocs(),
      empresas: { emp1: { nombre: 'Transporte', activa: true } },
      destinos: { d1: { nombre: 'Planta', activo: true, doorIds: ['p1'] } },
      settings: {
        visitas: { dominiosAnfitrion: [REMOVED, KEPT] },
        doorsConfig: { doors: [{ id: 'p1', name: 'Molinete', active: true }] }
      },
      users: {
        bloqueado: user(`bloqueado@${REMOVED}`, 'empleado-visitas'),
        queda: user(`queda@${KEPT}`, 'empleado-visitas'),
        solicita: user(`solicita@${REMOVED}`, 'empleado-solicitar-visitas'),
        sup: user(`seguridad@${KEPT}`, 'supervisor')
      },
      visitas: {
        'v-previa': {
          estado: 'autorizada',
          createdByUserId: 'bloqueado',
          nombreVisitante: 'Ana Gomez',
          dniVisitante: '28999888',
          dniVisitanteNormalized: '28999888',
          fechaHoraEsperada: VISIT_ISO,
          destinoId: 'd1',
          duracion: 'un_ingreso',
          motivo: 'antes',
          passCode: OLD_PASS,
          inviteToken: 'a'.repeat(32),
          allowedDoorIds: ['p1'],
          empresaId: 'emp1'
        }
      }
    });
    events = instrument(mem.db);
    const firestoreExports = { admin: {}, db: mem.db, FieldValue, Timestamp };

    const procStale = loadProcess(firestoreExports);
    const procSaver = loadProcess(firestoreExports);
    const procCold = loadProcess(firestoreExports);

    settingsStale = procStale.load('lib/visitasSettings.js');
    const warmed = await settingsStale.getVisitasSettings();
    assert.ok(
      warmed.dominiosAnfitrion.includes(REMOVED),
      'el proceso que va a atender al empleado tiene que haber leído el dominio antes de que lo saquen'
    );

    stale = await listen([
      procStale.load('routes/empleado.js'),
      procStale.load('routes/visitasAdmin.js'),
      procStale.load('routes/accessRequests.js')
    ]);
    saver = await listen([
      procSaver.load('routes/empleado.js'),
      procSaver.load('routes/visitasAdmin.js')
    ]);
    cold = await listen([
      procCold.load('routes/empleado.js')
    ]);

    const put = await saver.request('PUT', '/api/admin/visitas/settings', {
      token: tok('sup', 'supervisor'),
      body: { dominiosAnfitrion: [KEPT] }
    });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(mem.getDoc('settings', 'visitas').dominiosAnfitrion, [KEPT]);
  });

  after(async () => {
    await Promise.all([stale, saver, cold].filter(Boolean).map((srv) => srv.close()));
  });

  const writesAfter = (mark, name) => events.slice(mark).filter((ev) => ev.name === name);

  it('el proceso que guardó la lista nueva rechaza el dominio que acaba de sacar', async () => {
    const res = await saver.request('POST', '/api/empleado/visitas', {
      token: tok('bloqueado', 'empleado-visitas'),
      body: visitBody()
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.body.code, 'dominio_no_permitido');
  });

  it('un proceso que todavía no tenía la lista en memoria también la lee de la base y rechaza', async () => {
    const res = await cold.request('POST', '/api/empleado/visitas', {
      token: tok('bloqueado', 'empleado-visitas'),
      body: visitBody()
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.body.code, 'dominio_no_permitido');
  });

  it('el dominio que sigue permitido puede crear una visita autorizada en el proceso con cache viejo', async () => {
    const mark = events.length;
    const res = await stale.request('POST', '/api/empleado/visitas', {
      token: tok('queda', 'empleado-visitas'),
      body: visitBody()
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.visita.estado, 'autorizada');
    const door = doorDecision(res.body.visita);
    assert.equal(door.decision, 'grant');
    assert.equal(door.reason, 'pase_visita');
    assert.equal(door.passId, res.body.visita.passCode);
    assert.ok(writesAfter(mark, 'visitas').some((ev) => ev.op === 'set' && ev.estado === 'autorizada'));
  });

  it('sacar el dominio impide, en un proceso que ya tenía la lista vieja, emitir un pase que la puerta abre', async () => {
    const mark = events.length;
    const res = await stale.request('POST', '/api/empleado/visitas', {
      token: tok('bloqueado', 'empleado-visitas'),
      body: visitBody()
    });
    const door = res.status === 201 && res.body && res.body.visita
      ? doorDecision(res.body.visita)
      : null;
    const written = writesAfter(mark, 'visitas');
    assert.equal(
      res.status,
      403,
      `se creó la visita en estado ${res.body && res.body.visita && res.body.visita.estado} `
      + `y la puerta respondió ${door && door.decision}/${door && door.reason}`
    );
    assert.equal(res.body && res.body.code, 'dominio_no_permitido');
    assert.equal(
      written.length,
      0,
      `quedó escrita una visita (${written.map((ev) => `${ev.op}:${ev.estado}`).join(', ')}) antes de rechazar`
    );
  });

  it('editar una visita ya autorizada tampoco puede renovar el pase con la lista vieja', async () => {
    const mark = events.length;
    const before = mem.getDoc('visitas', 'v-previa').passCode;
    const res = await stale.request('PATCH', '/api/empleado/visitas/v-previa', {
      token: tok('bloqueado', 'empleado-visitas'),
      body: { motivo: 'despues de sacar el dominio' }
    });
    const after = mem.getDoc('visitas', 'v-previa');
    const door = res.status === 200 && res.body && res.body.visita
      ? doorDecision(res.body.visita)
      : null;
    assert.equal(
      res.status,
      403,
      `la edición dejó la visita en ${after.estado} y la puerta respondió `
      + `${door && door.decision}/${door && door.reason}`
    );
    assert.equal(res.body && res.body.code, 'dominio_no_permitido');
    assert.equal(after.passCode, before, 'el pase que la puerta acepta cambió');
    assert.equal(after.estado, 'autorizada');
    assert.equal(writesAfter(mark, 'visitas').filter((ev) => ev.id === 'v-previa').length, 0);
  });

  it('quien solo puede solicitar visitas tampoco pasa el control de dominio con la lista vieja', async () => {
    const mark = events.length;
    const res = await stale.request('POST', '/api/empleado/visitas', {
      token: tok('solicita', 'empleado-solicitar-visitas'),
      body: visitBody()
    });
    assert.equal(res.status, 403);
    assert.equal(res.body && res.body.code, 'dominio_no_permitido');
    assert.equal(writesAfter(mark, 'visitas').length, 0);
  });

  it('el pedido por la bandeja de autorizaciones usa la misma lista y no crea la solicitud', async () => {
    const mark = events.length;
    const res = await stale.request('POST', '/api/requests', {
      token: tok('bloqueado', 'empleado-visitas'),
      body: requestBody()
    });
    assert.equal(res.status, 403);
    assert.equal(res.body && res.body.code, 'dominio_no_permitido');
    assert.equal(writesAfter(mark, 'accessRequests').length, 0);
  });
});
