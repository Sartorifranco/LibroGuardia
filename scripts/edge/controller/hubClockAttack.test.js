'use strict';

/**
 * Reloj del controlador tomado de respuestas HTTP del hub sin firma.
 *
 * Contrato que tiene que cumplir el arreglo (estos tests fallan mientras el
 * controlador acepte `Date` o `x-mss-time` sin verificar):
 *
 * La hora solo se aplica si la respuesta trae, firmados con la clave privada
 * del hub (la pública ya está en config.hub.publicKey) y x-mss-device igual
 * a config.hub.deviceId:
 *
 *   x-mss-time  ms epoch, entero decimal
 *   x-mss-sig   Ed25519 en base64 de
 *               `time\n${deviceId}\n${x-mss-time}\n${sha256hex(body crudo)}`
 *
 * `Date` y un `x-mss-time` sin esa firma no mueven offsetMs ni sampledAt.
 * Si la firma cierra pero el desfase supera maxDriftMs, tampoco: se conserva
 * la muestra anterior. La firma tiene que atar el valor que se usa; un
 * `x-mss-time` distinto del texto firmado, otro body o el header `Date` no
 * sirven como hora.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { hashCredential } = require('../../../functions/lib/accessEngine');
const lanSign = require('../lib/lanSign');
const { openEdgeDb } = require('../lib/db');
const { hashBody } = require('../lib/db/chunkStore');
const { SKIP, tmpDir, rmDir } = require('../lib/db/_testkit');
const { MockOutput } = require('../drivers/outputs');
const { normalizeConfig } = require('./config');
const { Controller } = require('./controller');

const HUB_ID = 'hub-1';
const CTL_ID = 'ctl-reloj';
const EARLY_MS = 45_000;
const SHIFT_MS = 90_000;
const BACK_MS = 110_000;
const BIG_MS = 10 * 60 * 1000;
const SLOP_MS = 5_000;

const DNI = {
  turno: '20111001',
  visita: '20111002',
  citado: '20111003',
  pase: '20111004',
  tarde: '20111005'
};

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localMinute(ms) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const parts = {};
  for (const p of fmt.formatToParts(ms)) parts[p.type] = p.value;
  return {
    weekday: WEEKDAYS[parts.weekday],
    minuteOfDay: (Number(parts.hour) % 24) * 60 + Number(parts.minute)
  };
}

function hhmm(mins) {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** Ventana de turno que incluye el minuto local de `ms` y no el minuto anterior. */
function shiftSchedule(ms) {
  const start = localMinute(ms).minuteOfDay;
  const end = Math.min(1440, start + 10);
  return {
    id: 'turno_hoy',
    intervals: [{ days: [0, 1, 2, 3, 4, 5, 6], from: hhmm(start), to: end === 1440 ? '24:00' : hhmm(end) }],
    toleranceBeforeMin: 0,
    toleranceAfterMin: 0
  };
}

/**
 * Firma de hora del hub. `body` es el texto exacto que viaja en la respuesta.
 * @returns {{'x-mss-device':string,'x-mss-time':string,'x-mss-sig':string}}
 */
function hubTimeHeaders({ privateKey, deviceId, timeMs, body }) {
  const ts = String(Math.round(Number(timeMs)));
  const text = `time\n${deviceId}\n${ts}\n${lanSign.sha256Hex(body)}`;
  return {
    'x-mss-device': deviceId,
    'x-mss-time': ts,
    'x-mss-sig': lanSign.signString(privateKey, text)
  };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

describe('reloj del controlador: la hora del hub sin firma no decide el acceso', { skip: SKIP }, () => {
  /** @type {http.Server} */
  let server;
  let port;
  /** Respuesta que el próximo request del controlador va a recibir. */
  let script;
  /** @type {string[]} */
  let hits;

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        hits.push(`${req.method} ${req.url}`);
        const wanted = script.bodyRaw != null ? script.bodyRaw : JSON.stringify(script.body);
        const signedOver = script.signBody != null ? script.signBody : wanted;
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(wanted)
        };
        if (script.sign) {
          Object.assign(headers, hubTimeHeaders({
            privateKey: script.privateKey,
            deviceId: script.deviceId,
            timeMs: script.timeMs,
            body: signedOver
          }));
          if (script.advertiseTimeMs != null) headers['x-mss-time'] = String(Math.round(script.advertiseTimeMs));
        } else if (script.timeMs != null) {
          headers['x-mss-time'] = String(Math.round(script.timeMs));
        }
        if (script.dateMs != null) headers.Date = new Date(script.dateMs).toUTCString();
        res.writeHead(script.status, headers);
        res.end(wanted);
      });
    });
    port = await listen(server);
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  /**
   * Controlador real contra un hub HTTP local. La config es la de producción:
   * reloj `auto`, hub por http, clave pública del hub cargada, sin cliente inyectado.
   */
  async function boot() {
    hits = [];
    const t0 = Date.now();
    const cloud = lanSign.generateKeyPair();
    const hubKeys = lanSign.generateKeyPair();
    const ctlKeys = lanSign.generateKeyPair();
    const dir = tmpDir('lg-edge-clock-');
    const door = (id) => ({
      id,
      name: id,
      enabled: true,
      controllerId: CTL_ID,
      unlockSec: 3,
      sides: ['in', 'out'],
      readers: [{ id: `${id}-in`, side: 'in' }]
    });
    const cred = (dni, cardholderId) => ({
      type: 'dni', valueHash: hashCredential('dni', dni), status: 'active', cardholderId
    });
    const bodies = {
      doors: {
        site: { id: 'principal', tz: 'America/Argentina/Buenos_Aires' },
        policy: { repeatWindowSec: 0, tz: 'America/Argentina/Buenos_Aires' },
        doors: [door('p1'), door('p2')],
        schedules: [{ id: '24x7', always: true }, shiftSchedule(t0)],
        interlockGroups: [],
        accessGroups: []
      },
      'ch-00': {
        cardholders: [
          {
            id: 'turno', status: 'active', name: 'Turno', shiftScheduleId: 'turno_hoy',
            doors: [{ doorId: 'p2', scheduleId: '24x7' }],
            credentials: [cred(DNI.turno, 'turno')]
          },
          { id: 'visita', status: 'active', name: 'Visita', credentials: [cred(DNI.visita, 'visita')] },
          {
            id: 'citado', status: 'active', name: 'Citado', requiresGrant: true,
            doors: [{ doorId: 'p1', scheduleId: '24x7' }],
            credentials: [cred(DNI.citado, 'citado')]
          },
          { id: 'tarde', status: 'active', name: 'Tarde', credentials: [cred(DNI.tarde, 'tarde')] }
        ]
      },
      'grants-20261212': {
        grants: [
          {
            id: 'g_vis', cardholderId: 'visita', source: 'visita', refId: 'vis_1', doors: ['p1'],
            from: t0 + EARLY_MS, to: t0 + 2 * 60 * 60 * 1000
          },
          {
            id: 'g_cit', cardholderId: 'citado', source: 'citacion', refId: 'cit_1', doors: ['p1'],
            from: t0 + EARLY_MS, to: t0 + 2 * 60 * 60 * 1000
          },
          {
            id: 'g_tarde', cardholderId: 'tarde', source: 'visita', refId: 'vis_2', doors: ['p1'],
            from: t0 - 2 * 60 * 60 * 1000, to: t0 - 30_000
          }
        ]
      },
      passes: {
        passes: [{
          id: 'pase-1', dni: DNI.pase, doors: ['p1'], status: 'autorizada',
          validFrom: t0 + EARLY_MS, validTo: t0 + 2 * 60 * 60 * 1000
        }]
      }
    };
    const config = normalizeConfig({
      deviceId: CTL_ID,
      dataDir: dir,
      hub: { url: `http://127.0.0.1:${port}`, deviceId: HUB_ID, publicKey: hubKeys.publicKeyPem },
      cloud: { headPublicKeys: { k1: cloud.publicKeyB64 } },
      clock: { trusted: 'auto', maxDriftMs: 120000 },
      interlock: { enabled: false },
      simulation: { enabled: true },
      doors: ['p1', 'p2'].map((id) => ({
        id,
        readers: [{ id: `${id}-in`, driver: 'stdin', side: 'in' }],
        output: { driver: 'mock', name: id },
        inputs: { driver: 'none' }
      }))
    }, dir);
    const edge = openEdgeDb(path.join(dir, 'edge.db'), {
      role: 'controller',
      deviceId: CTL_ID,
      myDoorIds: ['p1', 'p2'],
      verifyHead: (h) => lanSign.verifyHead(h, { k1: cloud.publicKeyB64 })
    });
    let head = { version: 1, chunks: {} };
    for (const [name, body] of Object.entries(bodies)) head.chunks[name] = { v: 1, hash: hashBody(body) };
    head = lanSign.signHead(head, cloud.privateKeyPem, 'k1');
    const applied = edge.chunks.applyHead(head, bodies);
    if (!applied.applied) throw new Error(`no se aplicó el bundle: ${applied.reason}`);

    const controller = new Controller({
      config,
      edge,
      privateKeyPem: ctlKeys.privateKeyPem,
      driverDeps: {
        createOutput: (cfg) => new MockOutput(cfg)
      }
    });
    await controller.start({ hub: false, readers: false });

    const pulses = (doorId) => controller.doors.get(doorId).output.calls.filter((c) => c.op === 'pulse' && !c.failed).length;

    async function call(which) {
      if (which === 'events') return controller.hub.pushEvents({ deviceId: CTL_ID, events: [] });
      if (which === 'head') return controller.hub.getHead();
      if (which === 'chunks') return controller.hub.getChunks(['doors']);
      throw new Error(which);
    }

    async function round(which, reply) {
      const before = hits.length;
      script = {
        status: 200,
        body: which === 'chunks' ? { chunks: {} } : which === 'head' ? { head: { version: 1 } } : { ackSeq: 0 },
        sign: false,
        privateKey: hubKeys.privateKeyPem,
        deviceId: HUB_ID,
        timeMs: null,
        dateMs: null,
        advertiseTimeMs: null,
        bodyRaw: null,
        signBody: null,
        ...reply
      };
      let error = null;
      try {
        await call(which);
      } catch (err) {
        error = err;
      }
      const pathHit = hits[before];
      return { error, pathHit, offsetMs: controller.edgeClock.offsetMs, trusted: controller.edgeClock.trusted(), now: controller.now() };
    }

    async function sync() {
      const r = await round('events', { sign: true, timeMs: Date.now() });
      if (r.error) throw r.error;
      assert.equal(r.trusted, true, 'una hora firmada por el hub y dentro del desfase deja el reloj confiable');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `desfase inicial ${r.offsetMs}`);
      return r;
    }

    async function scan(dni, doorId) {
      const n = pulses(doorId);
      const decision = await controller.handleCredential({
        type: 'dni', value: dni, doorId, readerId: `${doorId}-in`, side: 'in'
      });
      return { decision, pulsed: pulses(doorId) > n };
    }

    return {
      t0,
      controller,
      hubKeys,
      pulses,
      round,
      sync,
      scan,
      cleanup: async () => {
        await controller.stop();
        controller.close();
        rmDir(dir);
      }
    };
  }

  it('POST /edge/events: x-mss-time adelantado sin firma no abre una visita que todavía no empezó', async () => {
    const h = await boot();
    try {
      await h.sync();
      const before = await h.scan(DNI.visita, 'p1');
      assert.equal(before.decision.decision, 'deny');
      assert.equal(before.decision.reason, 'visita_antes_de_ventana');
      assert.equal(before.pulsed, false);

      const r = await h.round('events', { timeMs: Date.now() + SHIFT_MS });
      assert.equal(r.pathHit, 'POST /edge/events');
      assert.equal(r.error, null);
      const after = await h.scan(DNI.visita, 'p1');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `la hora sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(r.trusted, true);
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_antes_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('GET /edge/config/head: x-mss-time sin firma no adelanta una citación', async () => {
    const h = await boot();
    try {
      await h.sync();
      const r = await h.round('head', { timeMs: Date.now() + SHIFT_MS });
      assert.equal(r.pathHit, 'GET /edge/config/head');
      assert.equal(r.error, null);
      const after = await h.scan(DNI.citado, 'p1');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `la hora sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(after.decision.decision, 'deny');
      assert.notEqual(after.decision.reason, 'citacion_hoy');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('GET /edge/config/chunks: x-mss-time sin firma no adelanta un pase de visita', async () => {
    const h = await boot();
    try {
      await h.sync();
      const r = await h.round('chunks', { timeMs: Date.now() + SHIFT_MS });
      assert.match(r.pathHit, /^GET \/edge\/config\/chunks/);
      assert.equal(r.error, null);
      const after = await h.scan(DNI.pase, 'p1');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `la hora sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_antes_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('el header Date, sin x-mss-time, no corre la ventana de una visita', async () => {
    const h = await boot();
    try {
      await h.sync();
      const r = await h.round('events', { timeMs: null, dateMs: Date.now() + SHIFT_MS });
      assert.equal(r.error, null);
      const after = await h.scan(DNI.visita, 'p1');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `el Date sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_antes_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('atrasar el reloj menos de dos minutos no deja entrar a quien ya se le venció la visita', async () => {
    const h = await boot();
    try {
      await h.sync();
      const before = await h.scan(DNI.tarde, 'p1');
      assert.equal(before.decision.decision, 'deny');
      assert.equal(before.decision.reason, 'visita_fuera_de_ventana');
      const r = await h.round('events', { timeMs: Date.now() - SHIFT_MS });
      assert.equal(r.error, null);
      const after = await h.scan(DNI.tarde, 'p1');
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `la hora sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_fuera_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('atrasar el reloj menos de dos minutos no niega el turno que sí está vigente', async () => {
    const h = await boot();
    try {
      await h.sync();
      const r = await h.round('events', { timeMs: Date.now() - BACK_MS });
      assert.equal(r.error, null);
      const after = await h.scan(DNI.turno, 'p2');
      assert.equal(r.trusted, true, `trusted tras atraso; decisión ${after.decision.decision}/${after.decision.reason}`);
      assert.ok(Math.abs(r.offsetMs) < SLOP_MS, `la hora sin firma movió el reloj a ${r.offsetMs}; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.equal(after.decision.decision, 'grant');
      assert.equal(after.decision.reason, 'turno_hoy');
      assert.equal(after.pulsed, true);
    } finally {
      await h.cleanup();
    }
  });

  it('un desfase grande sin firma no borra la muestra anterior ni corta el turno', async () => {
    const h = await boot();
    try {
      const synced = await h.sync();
      const r = await h.round('events', { timeMs: Date.now() + BIG_MS });
      assert.equal(r.error, null);
      const after = await h.scan(DNI.turno, 'p2');
      assert.equal(r.trusted, true, `trusted tras desfase grande; decisión ${after.decision.decision}/${after.decision.reason}; pulso ${after.pulsed}`);
      assert.ok(Math.abs(r.offsetMs - synced.offsetMs) < SLOP_MS, `se reemplazó la muestra buena (${synced.offsetMs} → ${r.offsetMs}); decisión ${after.decision.decision}/${after.decision.reason}`);
      assert.equal(after.decision.decision, 'grant');
      assert.equal(after.decision.reason, 'turno_hoy');
      assert.equal(after.pulsed, true);
    } finally {
      await h.cleanup();
    }
  });

  it('una respuesta de error (500 y 404) con hora corrida tampoco mueve el reloj', async () => {
    const h = await boot();
    try {
      const synced = await h.sync();
      const err500 = await h.round('events', { status: 500, body: { code: 'INTERNAL' }, timeMs: Date.now() + BIG_MS });
      assert.equal(err500.error && err500.error.status, 500);
      assert.equal(err500.pathHit, 'POST /edge/events');
      assert.ok(Math.abs(err500.offsetMs - synced.offsetMs) < SLOP_MS, `el 500 movió el reloj a ${err500.offsetMs}`);
      assert.equal(err500.trusted, true);

      const err404 = await h.round('head', { status: 404, body: { code: 'NO_CONFIG' }, timeMs: Date.now() + SHIFT_MS });
      assert.equal(err404.error, null, 'getHead traduce el 404 en null');
      assert.equal(err404.pathHit, 'GET /edge/config/head');
      assert.ok(Math.abs(err404.offsetMs - synced.offsetMs) < SLOP_MS, `el 404 movió el reloj a ${err404.offsetMs}`);
      const after = await h.scan(DNI.visita, 'p1');
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_antes_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('firma de otra clave, de otro equipo, de otro body o de otra hora no se aplica', async () => {
    const h = await boot();
    try {
      const synced = await h.sync();
      const other = lanSign.generateKeyPair();
      const raw = JSON.stringify({ ackSeq: 0 });
      const cases = [
        { name: 'otra clave', sign: true, privateKey: other.privateKeyPem, timeMs: Date.now() + SHIFT_MS },
        { name: 'otro equipo', sign: true, deviceId: 'intruso', timeMs: Date.now() + SHIFT_MS },
        {
          name: 'body distinto',
          sign: true,
          timeMs: Date.now() + SHIFT_MS,
          bodyRaw: raw,
          signBody: JSON.stringify({ ackSeq: 1 })
        },
        {
          name: 'hora distinta a la firmada',
          sign: true,
          timeMs: Date.now(),
          advertiseTimeMs: Date.now() + SHIFT_MS
        }
      ];
      for (const c of cases) {
        const r = await h.round('events', c);
        assert.equal(r.error, null, c.name);
        assert.ok(Math.abs(r.offsetMs - synced.offsetMs) < SLOP_MS, `${c.name} movió el reloj a ${r.offsetMs}`);
      }
      const after = await h.scan(DNI.visita, 'p1');
      assert.equal(after.decision.decision, 'deny');
      assert.equal(after.decision.reason, 'visita_antes_de_ventana');
      assert.equal(after.pulsed, false);
    } finally {
      await h.cleanup();
    }
  });

  it('una hora firmada dentro del desfase sí se usa, y un Date distinto no la pisa', async () => {
    const h = await boot();
    try {
      await h.sync();
      const stamped = Date.now() + SHIFT_MS;
      const r = await h.round('events', {
        sign: true,
        timeMs: stamped,
        dateMs: Date.now() + BIG_MS
      });
      assert.equal(r.error, null);
      assert.equal(r.trusted, true);
      assert.ok(Math.abs(r.offsetMs - SHIFT_MS) < SLOP_MS, `se esperaba ~${SHIFT_MS} y quedó ${r.offsetMs}`);
      const after = await h.scan(DNI.visita, 'p1');
      assert.equal(after.decision.decision, 'grant');
      assert.equal(after.decision.reason, 'visita_autorizada');
      assert.equal(after.pulsed, true);
    } finally {
      await h.cleanup();
    }
  });

  it('una hora firmada que supera el desfase máximo no reemplaza la muestra anterior', async () => {
    const h = await boot();
    try {
      const synced = await h.sync();
      const r = await h.round('head', { sign: true, timeMs: Date.now() + BIG_MS });
      assert.equal(r.pathHit, 'GET /edge/config/head');
      assert.equal(r.error, null);
      assert.equal(r.trusted, true);
      assert.ok(Math.abs(r.offsetMs - synced.offsetMs) < SLOP_MS, `el desfase grande firmado reemplazó la muestra (${r.offsetMs})`);
      const after = await h.scan(DNI.turno, 'p2');
      assert.equal(after.decision.decision, 'grant');
      assert.equal(after.decision.reason, 'turno_hoy');
      assert.equal(after.pulsed, true);
      const chunks = await h.round('chunks', { sign: true, timeMs: Date.now() - BIG_MS });
      assert.match(chunks.pathHit, /^GET \/edge\/config\/chunks/);
      assert.equal(chunks.trusted, true);
      assert.ok(Math.abs(chunks.offsetMs - synced.offsetMs) < SLOP_MS, `el desfase grande firmado en chunks reemplazó la muestra (${chunks.offsetMs})`);
    } finally {
      await h.cleanup();
    }
  });
});
