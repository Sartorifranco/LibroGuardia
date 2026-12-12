/**
 * Una citación dada de baja no debe dejar entrar ni pulsar el relé de la nube.
 *
 * El alta (admin o datos maestros) escribe la autorización y, además, una fila
 * en la colección vieja `citaciones`. Desactivar la autorización solo pone
 * `active: false`. El escaneo en la nube, si no hay autorización activa, sigue
 * aceptando esa fila y abre la puerta cuando la persona tiene puertas.
 *
 * Estos tests describen el comportamiento correcto: fallan mientras ese ingreso
 * siga ocurriendo y tienen que pasar cuando el fallo esté corregido.
 *
 * No cubren el puente de importación ni la carga masiva de citaciones: esas
 * rutas escriben solo `authorizations`, no la colección vieja.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  setupHarness,
  startRouters,
  defaultRoleDocs,
  signTestToken,
  TEST_JWT_SECRET
} = require('./helpers/routeHarness');

const RELAY_URL = 'http://127.0.0.1:9/relay-pulse';
const DOOR_ID = 'puerta-cloud';
const READER_ID = 'INGRESO_P1';
const DNI = '30111222';

const pdf417For = (dni) =>
  `00000001@PEREZ@JUAN@M@${dni}@A@01/01/1980@01/01/2020`;

const installRelayFetch = () => {
  const calls = [];
  const previous = global.fetch;
  global.fetch = async (url, options) => {
    const target = String(url);
    calls.push({ url: target });
    if (target === RELAY_URL) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return previous(url, options);
  };
  return {
    calls,
    pulses: () => calls.filter((call) => call.url === RELAY_URL).length,
    restore() { global.fetch = previous; }
  };
};

const plantInitial = () => ({
  roles: defaultRoleDocs(),
  users: {
    admin: { username: 'admin', role: 'admin', active: true, passwordVersion: 1 },
    kiosk: { username: 'molinete', role: 'guardia', active: true, passwordVersion: 1 }
  },
  people: {
    'p-citado': {
      dni: DNI,
      dniNormalized: DNI,
      idNumber: DNI,
      idNumberNormalized: DNI,
      nombre: 'Juan Perez',
      name: 'Juan Perez',
      nameKey: 'juan perez',
      nameTokens: 'juan perez',
      active: true,
      origen: 'manual',
      allowedDoorIds: [DOOR_ID]
    }
  },
  settings: {
    accessControl: {
      enabled: true,
      triggerOn: 'ingreso',
      allowManualOverride: false,
      pulseMode: 'timed',
      pulseSeconds: 3,
      denyMessage: 'Acceso denegado: no tiene autorización vigente'
    },
    doorsConfig: {
      defaultDoorId: DOOR_ID,
      doors: [{
        id: DOOR_ID,
        name: 'Puerta cloud',
        relayMode: 'cloud',
        autoOpenOnAuth: true,
        authMethods: ['dni'],
        readers: [{ id: READER_ID, direction: 'ingreso' }],
        readerIds: [READER_ID],
        pulseSeconds: 3,
        device: {
          driver: 'generic_http',
          httpUrl: RELAY_URL,
          httpMethod: 'POST'
        }
      }]
    }
  }
});

const boot = async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  const relay = installRelayFetch();
  const mem = setupHarness({ initial: plantInitial() });
  const srv = await startRouters([
    'routes/authorizations.js',
    'routes/masterData.js',
    'routes/access.js',
    'routes/entries.js'
  ]);
  const today = require('../lib/normalize').getArgentinaDateString(new Date());
  const adminToken = signTestToken({ id: 'admin', role: 'admin' });
  const kioskToken = signTestToken({ id: 'kiosk', role: 'guardia' });
  return { mem, srv, relay, today, adminToken, kioskToken };
};

const scanKiosk = (srv, token, dni = DNI) => srv.request('POST', '/api/access/kiosk-scan', {
  token,
  body: { rawData: pdf417For(dni), doorId: DOOR_ID, readerId: READER_ID }
});

const scanIngest = (srv, token, dni = DNI) => srv.request('POST', '/api/access/ingest', {
  token,
  body: {
    authMethod: 'dni',
    rawData: pdf417For(dni),
    doorId: DOOR_ID,
    readerId: READER_ID
  }
});

const createAdminCitacion = (srv, token, today) => srv.request('POST', '/api/admin/authorizations', {
  token,
  body: {
    type: 'citacion',
    name: 'Juan Perez',
    idNumber: DNI,
    company: 'Transporte',
    destination: 'Planta',
    startDate: today,
    endDate: today,
    notes: 'citacion de prueba'
  }
});

const createMasterCitacion = (srv, token, today) => srv.request('POST', '/api/master-data/citaciones', {
  token,
  body: {
    name: 'Juan Perez',
    idNumber: DNI,
    company: 'Transporte',
    destination: 'Planta',
    appointmentDate: today,
    notes: 'citacion de prueba'
  }
});

const assertDeniedWithoutPulse = (res, relay, label, pulsesBefore = 0) => {
  assert.equal(res.status, 200, `${label}: ${res.text}`);
  assert.equal(res.body.authorized, false, `${label}: no debe autorizar`);
  assert.notEqual(res.body.relayTriggered, true, `${label}: no debe pulsar el relé`);
  assert.equal(relay.pulses(), pulsesBefore, `${label}: el relé no debe recibir el pulso`);
};

describe('citación desactivada y fila legacy', () => {
  let ctx;

  before(async () => {
    ctx = await boot();
  });

  after(async () => {
    ctx.relay.restore();
    await ctx.srv.close();
  });

  it('con la citación todavía activa, el escaneo de DNI abre la puerta cloud', async () => {
    const created = await createAdminCitacion(ctx.srv, ctx.adminToken, ctx.today);
    assert.equal(created.status, 201, created.text);
    const person = ctx.mem.getDoc('people', 'p-citado');
    assert.ok(
      Array.isArray(person?.allowedDoorIds) && person.allowedDoorIds.includes(DOOR_ID),
      'la ficha tiene que conservar la puerta'
    );

    const res = await scanKiosk(ctx.srv, ctx.kioskToken);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.authorized, true, res.body?.message || res.text);
    assert.equal(res.body.authorizationType, 'citacion');
    assert.equal(res.body.relayTriggered, true);
    assert.equal(ctx.relay.pulses(), 1);
    assert.equal(ctx.relay.calls.some((call) => call.url === RELAY_URL), true);
  });
});

describe('baja de la autorización de admin', () => {
  let ctx;

  before(async () => {
    ctx = await boot();
  });

  after(async () => {
    ctx.relay.restore();
    await ctx.srv.close();
  });

  it('DELETE /api/admin/authorizations deja de autorizar y no pulsa el relé', async () => {
    const created = await createAdminCitacion(ctx.srv, ctx.adminToken, ctx.today);
    assert.equal(created.status, 201, created.text);
    const authId = created.body?.authorization?.id;
    assert.ok(authId);

    const removed = await ctx.srv.request('DELETE', `/api/admin/authorizations/${authId}`, {
      token: ctx.adminToken
    });
    assert.equal(removed.status, 200, removed.text);

    const res = await scanKiosk(ctx.srv, ctx.kioskToken);
    assertDeniedWithoutPulse(res, ctx.relay, 'kiosk-scan tras DELETE');
    assert.notEqual(res.body.authorizationType, 'citacion');
  });
});

describe('baja de la citación cargada en datos maestros', () => {
  let ctx;

  before(async () => {
    ctx = await boot();
  });

  after(async () => {
    ctx.relay.restore();
    await ctx.srv.close();
  });

  it('POST /api/master-data/citaciones y luego DELETE no abre la puerta por ingest', async () => {
    const created = await createMasterCitacion(ctx.srv, ctx.adminToken, ctx.today);
    assert.equal(created.status, 201, created.text);
    const authId = created.body?.citacion?.id;
    assert.ok(authId);

    const removed = await ctx.srv.request('DELETE', `/api/admin/authorizations/${authId}`, {
      token: ctx.adminToken
    });
    assert.equal(removed.status, 200, removed.text);

    const res = await scanIngest(ctx.srv, ctx.kioskToken);
    assertDeniedWithoutPulse(res, ctx.relay, 'ingest tras DELETE');
  });
});

const deactivateLeavingLegacyRow = async (ctx) => {
  const created = await createAdminCitacion(ctx.srv, ctx.adminToken, ctx.today);
  assert.equal(created.status, 201, created.text);
  const authId = created.body.authorization.id;

  const { db } = require('../firestore');
  const legacy = await db.collection('citaciones')
    .where('idNumberNormalized', '==', DNI)
    .where('appointmentDate', '==', ctx.today)
    .get();
  assert.equal(legacy.empty, false, 'el alta deja la fila legacy');

  const stored = ctx.mem.getDoc('authorizations', authId);
  ctx.mem.setDoc('authorizations', authId, { ...stored, active: false });
  return authId;
};

describe('fila legacy que sigue presente con la autorización inactiva', { concurrency: 1 }, () => {
  let ctx;

  before(async () => {
    ctx = await boot();
    await deactivateLeavingLegacyRow(ctx);
  });

  after(async () => {
    ctx.relay.restore();
    await ctx.srv.close();
  });

  it('kiosk-scan no admite ni pulsa', async () => {
    const pulsesBefore = ctx.relay.pulses();
    const kiosk = await scanKiosk(ctx.srv, ctx.kioskToken);
    assertDeniedWithoutPulse(kiosk, ctx.relay, 'kiosk-scan con fila legacy', pulsesBefore);
  });

  it('POST /api/access/validar no autoriza', async () => {
    const validar = await ctx.srv.request('POST', '/api/access/validar', {
      token: ctx.kioskToken,
      body: { dni: DNI, nombre: 'Juan', apellido: 'Perez', tipoMovimiento: 'ingreso', channel: 'molinete' }
    });
    assert.equal(validar.status, 200, validar.text);
    assert.equal(validar.body.authorized, false);
  });

  it('POST /api/access/evaluate no autoriza', async () => {
    const evaluated = await ctx.srv.request('POST', '/api/access/evaluate', {
      token: ctx.adminToken,
      body: { idNumber: DNI, movementType: 'ingreso', entrySource: 'scan', name: 'Juan Perez' }
    });
    assert.equal(evaluated.status, 200, evaluated.text);
    assert.equal(evaluated.body.access.authorized, false);
  });

  it('POST /api/scan/resolve no trata el DNI como citado', async () => {
    const pulsesBefore = ctx.relay.pulses();
    const resolved = await ctx.srv.request('POST', '/api/scan/resolve', {
      token: ctx.adminToken,
      body: { rawData: pdf417For(DNI) }
    });
    assert.equal(resolved.status, 200, resolved.text);
    assert.equal(resolved.body.access.authorized, false);
    assert.notEqual(resolved.body.resolved?.hasCitacion, true);
    assert.equal(ctx.relay.pulses(), pulsesBefore);
  });

  it('POST /api/entries con entrySource scan no abre la puerta', async () => {
    const pulsesBefore = ctx.relay.pulses();
    const entry = await ctx.srv.request('POST', '/api/entries', {
      token: ctx.kioskToken,
      body: {
        type: 'personal',
        movementType: 'ingreso',
        name: 'Juan Perez',
        idNumber: DNI,
        entrySource: 'scan',
        doorId: DOOR_ID
      }
    });
    assert.equal(entry.status, 201, entry.text);
    assert.equal(entry.body.entry?.accessAuthorized, false);
    assert.notEqual(entry.body.entry?.relayTriggered, true);
    assert.equal(ctx.relay.pulses(), pulsesBefore);
  });
});
