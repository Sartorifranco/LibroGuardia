'use strict';

/**
 * Acuse de eventos y hora del hub sin firma.
 *
 * El controlador firma el POST /edge/events y, con el código actual, trata cualquier
 * HTTP 200 como prueba de que el hub guardó el lote y como muestra de reloj. Estos
 * tests recorren HubClient + EventPusher + journal + EdgeClock + decide() contra un
 * servidor HTTP que contesta en el lugar del hub. Tienen que fallar mientras esa
 * respuesta sin firma confirme el journal o corra el reloj, y pasar cuando:
 *
 *  - el hub firma el acuse con su clave Ed25519 enrolada (config.hub.publicKey);
 *  - el texto firmado es exactamente
 *      ACK\n<hubDeviceId>\n<controllerDeviceId>\n<ackSeq>\n<timeMs>
 *    con timeMs vacío si no afirma hora;
 *  - x-mss-device es el hub enrolado y x-mss-sig es la firma de ese texto;
 *  - x-mss-time, si viene, es el mismo timeMs cubierto por la firma;
 *  - el controlador aplica journal.ack solo si esa firma cierra y ackSeq es un entero
 *    entre 1 y el mayor seq del lote que acaba de enviar (inclusive);
 *  - un acuse que no cumple eso no marca filas: siguen pendientes y se reenvían;
 *  - la hora solo entra al EdgeClock si la misma firma la cubre. El header Date y un
 *    x-mss-time sin esa firma no mueven el reloj, ni en /edge/events ni en
 *    /edge/config/head ni en /edge/config/chunks, y tampoco si el HTTP no es 2xx.
 *
 * No está cubierto el acuse hub→nube (scripts/edge/hub/eventUploader.js), que es otro canal.
 *
 * Correr: node --test scripts/edge/controller/unsignedAck.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { decide, createMemorySnapshot } = require('../../../functions/lib/accessEngine');
const { buildChunks, ar } = require('../../../functions/test/accessEngineFixture');
const lanSign = require('../lib/lanSign');
const { openEdgeDb } = require('../lib/db');
const { SKIP, tmpDir, rmDir } = require('../lib/db/_testkit');
const { normalizeConfig } = require('./config');
const { Controller } = require('./controller');
const { HubClient } = require('./hubClient');

const CTL_ID = 'ctl-banco-1';
const HUB_ID = 'hub-banco';
const THU_10 = ar('2026-10-08', '10:00');
const SKEW_MS = 10 * 60 * 1000;
const OFFICE_DNI = '20000003';

/** Texto que tiene que cubrir la firma del hub. timeMs vacío = no afirma hora. */
function ackSigningText(hubDeviceId, controllerDeviceId, ackSeq, timeMs) {
  const time = timeMs === undefined || timeMs === null || timeMs === '' ? '' : String(timeMs);
  return `ACK\n${hubDeviceId}\n${controllerDeviceId}\n${ackSeq}\n${time}`;
}

function signedReply({
  privateKeyPem, hubDeviceId = HUB_ID, controllerDeviceId = CTL_ID, ackSeq, timeMs = '', json, status = 200, date
}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'x-mss-device': hubDeviceId,
    'x-mss-sig': lanSign.signString(privateKeyPem, ackSigningText(hubDeviceId, controllerDeviceId, ackSeq, timeMs))
  };
  if (timeMs !== '' && timeMs !== undefined && timeMs !== null) headers['x-mss-time'] = String(timeMs);
  if (date) headers.date = date;
  return { status, headers, json };
}

function unsignedReply({ json, status = 200, timeMs = null, date = null }) {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (timeMs !== null && timeMs !== undefined) headers['x-mss-time'] = String(timeMs);
  if (date) headers.date = date;
  return { status, headers, json };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/**
 * Controlador real apuntando al servidor que hace de hub (o de quien contesta antes).
 * El reloj de pared del equipo está fijo un jueves a las 10:00, dentro del horario de oficina.
 */
async function withController(run) {
  const steps = [];
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let posted = null;
      try { posted = raw ? JSON.parse(raw) : null; } catch (_) { posted = { raw }; }
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: posted });
      const step = steps.shift();
      const reply = typeof step === 'function' ? step() : (step || { status: 500, headers: {}, json: { code: 'SIN_GUION' } });
      const body = JSON.stringify(reply.json === undefined ? {} : reply.json);
      res.writeHead(reply.status || 200, { ...reply.headers, 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  const port = await listen(server);
  const dir = tmpDir('lg-unsigned-ack-');
  const ctlKeys = lanSign.generateKeyPair();
  const hubKeys = lanSign.generateKeyPair();
  const cloudKeys = lanSign.generateKeyPair();
  const config = normalizeConfig({
    deviceId: CTL_ID,
    dataDir: dir,
    hub: {
      url: `http://127.0.0.1:${port}`,
      deviceId: HUB_ID,
      publicKey: hubKeys.publicKeyB64,
      heartbeatMs: 60000
    },
    cloud: { headPublicKey: cloudKeys.publicKeyB64 },
    doors: [{
      id: 'p1',
      readers: [{ id: 'p1-in', driver: 'stdin', side: 'in' }],
      output: { driver: 'mock' },
      inputs: { driver: 'simulated' }
    }]
  }, dir);
  const edge = openEdgeDb(path.join(dir, 'edge.db'), {
    role: 'controller', deviceId: CTL_ID, myDoorIds: ['p1'], verifyHead: () => false
  });
  const clock = { now: () => THU_10, setTimeout, clearTimeout };
  const controller = new Controller({
    config,
    edge,
    privateKeyPem: ctlKeys.privateKeyPem,
    clock,
    driverDeps: {
      createOutput: () => ({ lock() {}, set() {}, pulse() {}, health: () => ({ ok: true }) }),
      createInput: () => ({ start() {}, stop() {}, health: () => ({ ok: true }) }),
      createReader: () => ({ start() {}, stop() {}, health: () => ({ ok: true }) })
    }
  });
  const snap = createMemorySnapshot(buildChunks());
  const badge = () => decide({
    snap,
    credential: { type: 'dni', value: OFFICE_DNI },
    doorId: 'D2',
    at: controller.now(),
    state: controller.engineState(),
    mode: 'scan'
  });
  try {
    assert.equal(controller.hub instanceof HubClient, true);
    assert.match(controller.hub.url, /^http:\/\//);
    assert.equal(controller.edgeClock.mode, 'auto');
    await run({ controller, edge, steps, seen, hubKeys, config, badge });
  } finally {
    server.close();
    try { edge.db.close(); } catch (_) { /* ya cerrada */ }
    rmDir(dir);
  }
}

function appendSensitive(journal) {
  return [
    journal.append({ type: 'alarm', doorId: 'p1', reason: 'door_forced', payload: { state: 'raised' } }),
    journal.append({ type: 'duress', doorId: 'p1', reason: 'duress', payload: { state: 'raised' } }),
    journal.append({ type: 'access', doorId: 'p1', side: 'in', decision: 'grant', reason: 'nivel_acceso', credType: 'dni' })
  ];
}

function pendingSeqs(journal) {
  return journal.pendingBatch(20).map((e) => e.seq);
}

/** Muestra firmada con la hora real: el desfase queda en cero y el reloj pasa a confiable. */
function trustStep(privateKeyPem) {
  return () => signedReply({ privateKeyPem, ackSeq: 0, timeMs: Date.now(), json: { ackSeq: 0 } });
}

async function trustClock({ controller, steps, hubKeys, badge }) {
  assert.equal(controller.edgeClock.trusted(), false);
  steps.push(trustStep(hubKeys.privateKeyPem));
  const r = await controller.pusher.pushOnce();
  assert.equal(r.ok, true, r.error);
  assert.equal(controller.edgeClock.trusted(), true);
  assert.ok(Math.abs(controller.edgeClock.offsetMs) < 5000, `desfase inicial ${controller.edgeClock.offsetMs}`);
  const grant = badge();
  assert.equal(grant.decision, 'grant', grant.reason);
  assert.equal(grant.reason, 'nivel_acceso');
}

describe('acuse y hora del hub sin firma', { skip: SKIP }, () => {
  it('un acuse firmado del lote confirma esas filas y el header Date no corre el reloj', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const events = appendSensitive(ctx.edge.journal);
      const last = events[events.length - 1].seq;
      const skewedDate = new Date(Date.now() + SKEW_MS).toUTCString();
      ctx.steps.push(signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: last,
        timeMs: '',
        date: skewedDate,
        json: { ackSeq: last }
      }));
      const pushed = await ctx.controller.pusher.pushOnce();
      assert.equal(pushed.ok, true, pushed.error);
      assert.deepEqual(pendingSeqs(ctx.edge.journal), []);
      for (const e of events) assert.equal(ctx.edge.journal.get(e.id).acked, true);
      assert.equal(ctx.controller.edgeClock.trusted(), true);
      assert.ok(Math.abs(ctx.controller.edgeClock.offsetMs) < 5000);
      const grant = ctx.badge();
      assert.equal(grant.decision, 'grant', grant.reason);
      const post = ctx.seen.at(-1);
      assert.equal(post.method, 'POST');
      assert.equal(post.url, '/edge/events');
      assert.equal(typeof post.headers['x-mss-sig'], 'string');
      assert.deepEqual(post.body.events.map((e) => e.reason), ['door_forced', 'duress', 'nivel_acceso']);
    });
  });

  it('un HTTP 200 sin firma no confirma alarmas ni el paso: siguen pendientes y se reenvían', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const events = appendSensitive(ctx.edge.journal);
      const last = events[events.length - 1].seq;
      const forged = () => unsignedReply({
        json: { ackSeq: last },
        timeMs: Date.now() + SKEW_MS
      });
      ctx.steps.push(forged());
      await ctx.controller.pusher.pushOnce();
      assert.deepEqual(pendingSeqs(ctx.edge.journal), events.map((e) => e.seq));
      for (const e of events) assert.equal(ctx.edge.journal.get(e.id).acked, false);
      assert.equal(ctx.edge.journal.stats().ackedUpto, 0);
      assert.equal(ctx.controller.edgeClock.trusted(), true);
      assert.ok(Math.abs(ctx.controller.edgeClock.offsetMs) < 5000);
      const grant = ctx.badge();
      assert.equal(grant.decision, 'grant', grant.reason);
      assert.notEqual(grant.reason, 'reloj_no_confiable');

      ctx.steps.push(forged());
      await ctx.controller.pusher.pushOnce();
      const again = ctx.seen.at(-1);
      assert.deepEqual(again.body.events.map((e) => e.id), events.map((e) => e.id));
      assert.deepEqual(pendingSeqs(ctx.edge.journal), events.map((e) => e.seq));
    });
  });

  it('un ackSeq firmado más alto que el último seq enviado no confirma nada, ni lo que no salió en el lote', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const events = appendSensitive(ctx.edge.journal);
      ctx.controller.pusher.batchSize = 1;
      const sent = events[0].seq;
      const tooHigh = events[events.length - 1].seq;
      assert.ok(tooHigh > sent);
      ctx.steps.push(signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: tooHigh,
        json: { ackSeq: tooHigh }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.deepEqual(pendingSeqs(ctx.edge.journal), events.map((e) => e.seq));
      assert.equal(ctx.seen.at(-1).body.events.map((e) => e.seq).join(','), String(sent));

      ctx.steps.push(signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: sent,
        json: { ackSeq: sent }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.equal(ctx.edge.journal.get(events[0].id).acked, true);
      assert.deepEqual(pendingSeqs(ctx.edge.journal), events.slice(1).map((e) => e.seq));
    });
  });

  it('no confirma si la firma es de otra clave, de otro controlador, o no coincide con el ackSeq del cuerpo', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const events = appendSensitive(ctx.edge.journal);
      const last = events[events.length - 1].seq;
      const other = lanSign.generateKeyPair();
      const bad = [
        signedReply({ privateKeyPem: other.privateKeyPem, ackSeq: last, json: { ackSeq: last } }),
        signedReply({
          privateKeyPem: ctx.hubKeys.privateKeyPem,
          controllerDeviceId: 'ctl-ajeno',
          ackSeq: last,
          json: { ackSeq: last }
        }),
        signedReply({
          privateKeyPem: ctx.hubKeys.privateKeyPem,
          ackSeq: events[0].seq,
          json: { ackSeq: last }
        })
      ];
      for (const reply of bad) {
        ctx.steps.push(reply);
        await ctx.controller.pusher.pushOnce();
        assert.deepEqual(pendingSeqs(ctx.edge.journal), events.map((e) => e.seq));
        assert.equal(ctx.controller.edgeClock.trusted(), true);
      }
    });
  });

  it('la hora firmada sincroniza; x-mss-time sin firma no corre el reloj en eventos, head, chunks ni en un error', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const offset = ctx.controller.edgeClock.offsetMs;
      const skewed = () => Date.now() + SKEW_MS;

      ctx.steps.push(unsignedReply({ json: { head: { version: 1 } }, timeMs: skewed() }));
      const head = await ctx.controller.hub.getHead();
      assert.equal(head.version, 1);
      assert.equal(ctx.controller.edgeClock.offsetMs, offset);
      assert.equal(ctx.controller.edgeClock.trusted(), true);

      ctx.steps.push(unsignedReply({ json: { chunks: {} }, timeMs: skewed() }));
      const chunks = await ctx.controller.hub.getChunks(['doors']);
      assert.deepEqual(chunks.chunks, {});
      assert.equal(ctx.controller.edgeClock.offsetMs, offset);
      assert.equal(ctx.controller.edgeClock.trusted(), true);

      ctx.steps.push(unsignedReply({ status: 500, json: { code: 'INTERNAL' }, timeMs: skewed() }));
      await assert.rejects(() => ctx.controller.hub.pushEvents({ deviceId: CTL_ID, events: [] }));
      assert.equal(ctx.controller.edgeClock.offsetMs, offset);
      assert.equal(ctx.controller.edgeClock.trusted(), true);
      const grant = ctx.badge();
      assert.equal(grant.decision, 'grant', grant.reason);

      ctx.steps.push(() => signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: 0,
        timeMs: Date.now() + 30 * 1000,
        json: { ackSeq: 0 }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.ok(ctx.controller.edgeClock.offsetMs > 20 * 1000);
      assert.ok(ctx.controller.edgeClock.offsetMs < 40 * 1000);
      assert.equal(ctx.controller.edgeClock.trusted(), true, '30 s sigue dentro de los 2 min');
    });
  });

  it('ackSeqByDevice firmado confirma ese seq, y un mapa más alto no pisa el ackSeq firmado', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      const events = appendSensitive(ctx.edge.journal);
      const last = events[events.length - 1].seq;
      ctx.steps.push(unsignedReply({
        json: { ackSeqByDevice: { [CTL_ID]: last } },
        timeMs: Date.now() + SKEW_MS
      }));
      await ctx.controller.pusher.pushOnce();
      assert.deepEqual(pendingSeqs(ctx.edge.journal), events.map((e) => e.seq));
      assert.equal(ctx.controller.edgeClock.trusted(), true);

      ctx.steps.push(signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: last,
        json: { ackSeqByDevice: { [CTL_ID]: last } }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.deepEqual(pendingSeqs(ctx.edge.journal), []);

      const more = appendSensitive(ctx.edge.journal);
      const first = more[0].seq;
      ctx.steps.push(signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: first,
        json: { ackSeq: first, ackSeqByDevice: { [CTL_ID]: more[more.length - 1].seq } }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.equal(ctx.edge.journal.get(more[0].id).acked, true);
      assert.equal(ctx.edge.journal.get(more[1].id).acked, false);
      assert.equal(ctx.edge.journal.get(more[2].id).acked, false);
    });
  });

  it('un desfase firmado mayor a dos minutos deja la ficha de horario denegada por reloj no confiable', async () => {
    await withController(async (ctx) => {
      await trustClock(ctx);
      ctx.steps.push(() => signedReply({
        privateKeyPem: ctx.hubKeys.privateKeyPem,
        ackSeq: 0,
        timeMs: Date.now() + SKEW_MS,
        json: { ackSeq: 0 }
      }));
      await ctx.controller.pusher.pushOnce();
      assert.equal(ctx.controller.edgeClock.trusted(), false);
      assert.equal(ctx.controller.engineState().clockTrusted, false);
      const denied = ctx.badge();
      assert.deepEqual([denied.decision, denied.reason], ['deny', 'reloj_no_confiable']);
    });
  });
});
