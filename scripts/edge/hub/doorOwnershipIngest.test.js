'use strict';

/**
 * El controlador que firma un POST /edge/events solo puede hablar por sus puertas.
 * El dueño es el de ControllerRegistry.ownerOf: controllerId de la puerta en el
 * snapshot y, si no hay, doorIds de la allowlist. Una puerta de otro equipo, o
 * una que no es de nadie, se rechaza entera: no entra al journal, no mueve
 * presencia ni pases, no toca alarmas ni el estado de la puerta, no se emite
 * por el bus y no se sube a la nube.
 *
 * Estas pruebas fallan mientras el hub acepte el doorId del cuerpo aunque la
 * firma sea de otro controlador.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const k = require('./_hubkit');

function siteBody() {
  const body = k.doorsBody({ doorCount: 2, controllers: ['ctl-a', 'ctl-b'] });
  body.areas = [{ id: 'planta' }, { id: 'exterior', exterior: true }];
  body.interlockGroups = [];
  body.doors = [
    {
      id: 'p-a', name: 'Puerta A', enabled: true, controllerId: 'ctl-a',
      sides: { in: { zoneFrom: null, zoneTo: 'planta' }, out: { zoneFrom: 'planta', zoneTo: null } }
    },
    {
      id: 'p-b', name: 'Puerta B', enabled: true, controllerId: 'ctl-b',
      sides: { in: { zoneFrom: null, zoneTo: 'planta' }, out: { zoneFrom: 'planta', zoneTo: null } }
    },
    {
      id: 'p-list', name: 'Puerta de lista', enabled: true,
      sides: { in: { zoneFrom: null, zoneTo: 'planta' }, out: { zoneFrom: 'planta', zoneTo: null } }
    }
  ];
  return body;
}

function siteState(hub) {
  const db = hub.edge.db;
  return {
    alarms: db.all('SELECT id, type, door_id, state, count FROM alarms ORDER BY id'),
    doors: db.all('SELECT door_id, state, since FROM door_state ORDER BY door_id'),
    presence: db.all('SELECT cardholder_id, area_id FROM presence ORDER BY cardholder_id'),
    pass: hub.live.passState(),
    events: db.all(
      'SELECT id, device_id, door_id, type, decision, side, reason, cardholder_id FROM events ORDER BY id'
    )
  };
}

describe('hub: la puerta del evento tiene que ser del controlador que firma', { skip: k.SKIP }, () => {
  const dirs = [];
  let cloudKeys; let hubKeys; let ctlAKeys; let ctlBKeys;
  let cloud; let built;
  let t0;

  before(() => {
    cloudKeys = k.generateKeyPair();
    hubKeys = k.generateKeyPair();
    ctlAKeys = k.generateKeyPair();
    ctlBKeys = k.generateKeyPair();
  });

  beforeEach(async () => {
    t0 = 1_700_000_000_000;
    cloud = await k.startFakeCloud({ hubPublicKey: hubKeys.publicKeyPem, deviceId: 'hub-1' });
    const dir = k.tmpDir('lg-hub-door-own-');
    dirs.push(dir);
    built = await k.buildHub({
      dir, cloud, cloudKeys, hubKeys,
      controllers: [
        // La allowlist de ctl-a miente y nombra p-b. Manda el controllerId del snapshot.
        { deviceId: 'ctl-a', publicKey: ctlAKeys.publicKeyPem, url: 'http://127.0.0.1:9', doorIds: ['p-a', 'p-b'] },
        { deviceId: 'ctl-b', publicKey: ctlBKeys.publicKeyPem, url: 'http://127.0.0.1:9', doorIds: ['p-b', 'p-list'] }
      ]
    });
    cloud.publish(1, { doors: siteBody() }, cloudKeys);
    await built.hub.headSource.pollNow();
    assert.equal(built.hub.configSync.configVersion(), 1);
    const snap = built.hub.edge.snapshot;
    assert.equal(built.hub.controllers.ownerOf('p-a', snap).deviceId, 'ctl-a');
    assert.equal(built.hub.controllers.ownerOf('p-b', snap).deviceId, 'ctl-b');
    assert.equal(built.hub.controllers.ownerOf('p-list', snap).deviceId, 'ctl-b');
    assert.equal(built.hub.controllers.ownerOf('p-nadie', snap), null);
  });

  afterEach(async () => {
    if (built) await built.hub.stop();
    if (cloud) await cloud.close();
  });

  after(() => dirs.forEach(k.rmDir));

  const push = (deviceId, keys, events, extra = {}) => k.ctlRequest(built.url, {
    method: 'POST', path: '/edge/events', body: { deviceId, events, ...extra }, deviceId, privateKey: keys.privateKey
  });

  function ev(deviceId, seq, fields) {
    const ts = t0 + seq * 1000;
    return { id: `${deviceId}:${seq}`, seq, ts, deviceId, ...fields, ts: fields.ts || ts };
  }

  async function settle() {
    await new Promise((r) => setTimeout(r, 400));
    if (built.hub.uploader && built.hub.uploader.running) await built.hub.uploader.running;
    if (built.hub.uploader) await built.hub.uploader.flush({ force: true });
  }

  function postedIds() {
    const ids = [];
    for (const batch of cloud.eventPosts) {
      for (const e of batch.events || []) ids.push(e.id);
    }
    return ids;
  }

  async function seedVictim() {
    const r = await push('ctl-b', ctlBKeys, [
      ev('ctl-b', 1, {
        type: 'access', decision: 'grant', doorId: 'p-b', side: 'in', cardholderId: 'ana', reason: 'nivel_acceso',
        payload: { stateEffects: { presence: { ana: { areaId: 'planta', ts: t0 + 1000 } } } }
      }),
      ev('ctl-b', 2, {
        type: 'access', decision: 'grant', doorId: 'p-b', side: 'in', reason: 'visita',
        payload: {
          passId: 'QR-1',
          stateEffects: {
            presence: { 'pass:QR-1': { areaId: 'planta', ts: t0 + 2000 } },
            pass: { id: 'QR-1', status: 'ingreso_registrado', usesDelta: 1 }
          }
        }
      }),
      ev('ctl-b', 3, { type: 'door_state', doorId: 'p-b', payload: { state: 'ABIERTA', since: t0 + 3000 } }),
      ev('ctl-b', 4, { type: 'alarm', doorId: 'p-b', reason: 'door_forced', payload: { state: 'raised' } }),
      ev('ctl-b', 5, { type: 'alarm', doorId: 'p-b', reason: 'held_open', payload: { state: 'raised' } }),
      ev('ctl-b', 6, { type: 'alarm', doorId: 'p-b', reason: 'duress', payload: { state: 'raised' } })
    ]);
    assert.equal(r.status, 200);
    assert.equal(r.body.inserted, 6);
    await settle();
    const st = siteState(built.hub);
    assert.equal(st.presence.find((p) => p.cardholder_id === 'ana').area_id, 'planta');
    assert.equal(st.pass['QR-1'].status, 'ingreso_registrado');
    assert.equal(st.pass['QR-1'].uses, 1);
    assert.equal(st.doors.find((d) => d.door_id === 'p-b').state, 'ABIERTA');
    assert.equal(st.alarms.find((a) => a.id === 'door_forced:p-b').state, 'active');
    assert.equal(st.alarms.find((a) => a.id === 'held_open:p-b').state, 'active');
    assert.equal(st.alarms.find((a) => a.id === 'duress:p-b').state, 'active');
    return st;
  }

  it('el dueño de la puerta sigue pudiendo registrar el paso, el pase y la alarma', async () => {
    const own = await push('ctl-a', ctlAKeys, [
      ev('ctl-a', 1, {
        type: 'access', decision: 'grant', doorId: 'p-a', side: 'in', cardholderId: 'ana', reason: 'nivel_acceso',
        payload: { stateEffects: { presence: { ana: { areaId: 'planta', ts: t0 + 1000 } } } }
      }),
      ev('ctl-a', 2, { type: 'door_state', doorId: 'p-a', payload: { state: 'ABIERTA', since: t0 + 2000 } }),
      ev('ctl-a', 3, { type: 'alarm', doorId: 'p-a', reason: 'door_forced', payload: { state: 'raised' } })
    ]);
    assert.equal(own.status, 200);
    assert.equal(own.body.inserted, 3);
    const listed = await push('ctl-b', ctlBKeys, [
      ev('ctl-b', 1, {
        type: 'access', decision: 'grant', doorId: 'p-list', side: 'in', cardholderId: 'beto', reason: 'nivel_acceso'
      })
    ]);
    assert.equal(listed.status, 200);
    const st = siteState(built.hub);
    assert.equal(st.presence.find((p) => p.cardholder_id === 'ana').area_id, 'planta');
    assert.equal(st.presence.find((p) => p.cardholder_id === 'beto').area_id, 'planta');
    assert.equal(st.doors.find((d) => d.door_id === 'p-a').state, 'ABIERTA');
    assert.equal(st.alarms.find((a) => a.id === 'door_forced:p-a').state, 'active');
    assert.ok(st.events.some((e) => e.id === 'ctl-b:1' && e.door_id === 'p-list'));
  });

  it('un lote firmado por otro controlador no escribe la puerta, la presencia, el pase ni las alarmas', async () => {
    const before = await seedVictim();
    const postedBefore = new Set(postedIds());
    const leaked = [];
    built.hub.bus.on('ingested', (fresh) => { leaked.push(...fresh); });
    const attackTs = t0 + 60_000;

    const forged = await push('ctl-a', ctlAKeys, [
      {
        id: 'ctl-a:1', seq: 1, ts: attackTs, doorId: 'p-b', side: 'in', type: 'access',
        decision: 'grant', reason: 'nivel_acceso', cardholderId: 'beto'
      },
      {
        id: 'ctl-a:2', seq: 2, ts: attackTs + 1000, deviceId: 'ctl-a', doorId: 'p-b', side: 'out',
        type: 'access', decision: 'grant', reason: 'nivel_acceso', cardholderId: 'ana',
        payload: { doorId: 'p-a', stateEffects: { presence: { ana: { areaId: 'exterior', ts: attackTs + 1000 } } } }
      },
      {
        id: 'ctl-a:3', seq: 3, ts: attackTs + 2000, deviceId: 'ctl-a', doorId: 'p-b', side: 'in',
        type: 'passage', decision: 'grant', reason: 'nivel_acceso', cardholderId: 'cara',
        payload: { stateEffects: { presence: { cara: { areaId: 'planta', ts: attackTs + 2000 } } } }
      },
      {
        id: 'ctl-a:4', seq: 4, ts: attackTs + 3000, deviceId: 'ctl-a', doorId: 'p-b', side: 'out',
        type: 'access', decision: 'grant', reason: 'visita',
        payload: {
          passId: 'QR-1',
          stateEffects: {
            presence: { 'pass:QR-1': { areaId: 'exterior', ts: attackTs + 3000 } },
            pass: { id: 'QR-1', status: 'egreso_registrado', usesDelta: 1 }
          }
        }
      },
      {
        id: 'ctl-a:5', seq: 5, ts: attackTs + 4000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'door_state', payload: { state: 'SEGURA', since: attackTs + 4000 }
      },
      {
        id: 'ctl-a:6', seq: 6, ts: attackTs + 5000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'alarm_clear', payload: { alarmType: 'duress' }
      },
      {
        id: 'ctl-a:7', seq: 7, ts: attackTs + 6000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'alarm', reason: 'held_open', payload: { state: 'cleared' }
      },
      {
        id: 'ctl-a:8', seq: 8, ts: attackTs + 7000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'alarm', reason: 'tamper', payload: { state: 'raised' }
      },
      {
        id: 'ctl-a:9', seq: 9, ts: attackTs + 8000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'approval_pending', decision: 'needs_approval', reason: 'requiere_aprobacion_guardia',
        payload: { approvalId: 'apr-falsa', name: 'Falso' }
      }
    ]);

    const after = siteState(built.hub);
    assert.deepEqual(after, before);
    assert.equal(forged.status, 400);
    assert.deepEqual(leaked, []);
    await settle();
    const newPosts = postedIds().filter((id) => !postedBefore.has(id));
    assert.deepEqual(newPosts, []);
  });

  it('tampoco acepta la puerta que solo figura en la allowlist de otro controlador', async () => {
    const before = siteState(built.hub);
    const forged = await push('ctl-a', ctlAKeys, [
      ev('ctl-a', 1, {
        type: 'access', decision: 'grant', doorId: 'p-list', side: 'out', cardholderId: 'ana', reason: 'nivel_acceso',
        payload: { stateEffects: { presence: { ana: { areaId: null, ts: t0 + 1000 } } } }
      }),
      ev('ctl-a', 2, { type: 'door_forced', doorId: 'p-list' }),
      ev('ctl-a', 3, { type: 'door_state', doorId: 'p-list', payload: { state: 'SEGURA', since: t0 + 3000 } })
    ]);
    assert.deepEqual(siteState(built.hub), before);
    assert.equal(forged.status, 400);
  });

  it('rechaza una puerta que no pertenece a ningún controlador enrolado', async () => {
    const before = siteState(built.hub);
    const forged = await push('ctl-a', ctlAKeys, [
      ev('ctl-a', 1, {
        type: 'access', decision: 'grant', doorId: 'p-nadie', side: 'in', cardholderId: 'ana', reason: 'nivel_acceso',
        payload: { stateEffects: { presence: { ana: { areaId: 'planta', ts: t0 + 1000 } }, pass: { id: 'QR-9', status: 'ingreso_registrado', usesDelta: 1 } } }
      })
    ]);
    assert.deepEqual(siteState(built.hub), before);
    assert.equal(forged.status, 400);
    assert.equal(built.hub.live.passState()['QR-9'], undefined);
  });

  it('si el lote mezcla una puerta propia y una ajena, la ajena no se aplica', async () => {
    const before = await seedVictim();
    const leaked = [];
    built.hub.bus.on('ingested', (fresh) => { leaked.push(...fresh); });
    const attackTs = t0 + 90_000;
    const mixed = await push('ctl-a', ctlAKeys, [
      ev('ctl-a', 1, {
        type: 'door_state', doorId: 'p-b', payload: { state: 'SEGURA', since: attackTs }
      }),
      ev('ctl-a', 2, {
        type: 'access', decision: 'grant', doorId: 'p-a', side: 'in', cardholderId: 'sola', reason: 'nivel_acceso',
        payload: { stateEffects: { presence: { sola: { areaId: 'planta', ts: attackTs + 1000 } } } }
      }),
      {
        id: 'ctl-a:3', seq: 3, ts: attackTs + 2000, deviceId: 'ctl-a', doorId: 'p-b',
        type: 'alarm_clear', payload: { alarmType: 'duress' }
      }
    ]);

    const st = siteState(built.hub);
    assert.equal(st.events.some((e) => e.door_id === 'p-b' && e.device_id === 'ctl-a'), false);
    assert.equal(st.doors.find((d) => d.door_id === 'p-b').state, 'ABIERTA');
    assert.equal(st.alarms.find((a) => a.id === 'duress:p-b').state, 'active');
    assert.equal(st.alarms.find((a) => a.id === 'door_forced:p-b').state, 'active');
    assert.equal(st.alarms.find((a) => a.id === 'held_open:p-b').state, 'active');
    assert.equal(leaked.some((e) => e.doorId === 'p-b'), false);
    if (mixed.status === 200) {
      assert.equal(st.events.some((e) => e.id === 'ctl-a:1' || e.id === 'ctl-a:3'), false);
    } else {
      assert.equal(mixed.status, 400);
      assert.deepEqual(st, before);
    }
  });
});
