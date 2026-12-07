/**
 * Servidor de prueba para la cola offline.
 * Arranca solo con OFFLINE_QUEUE_TEST_SERVER=1:
 *   OFFLINE_QUEUE_TEST_SERVER=1 node scripts/offlineQueueCrossUserServer.js
 */

const http = require('http');
const express = require('express');
const bcrypt = require('bcryptjs');
const {
  setupHarness,
  defaultRoleDocs,
  TEST_JWT_SECRET
} = require('../test/helpers/routeHarness');

const PLACEHOLDER_PASSWORD = 'placeholder-password';
const BRIDGE_ORIGIN = 'http://bridge.test';

const userDoc = (role, password) => ({
  username: role,
  role,
  active: true,
  passwordVersion: 1,
  permissions: [],
  password
});

async function main() {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  const password = bcrypt.hashSync(PLACEHOLDER_PASSWORD, 4);
  const pulses = [];
  const realFetch = global.fetch.bind(global);
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.startsWith(`${BRIDGE_ORIGIN}/`)) {
      pulses.push({ url: href, body: options.body || '' });
      return {
        ok: true,
        status: 200,
        json: async () => ({ command: '11*', message: 'ok' })
      };
    }
    return realFetch(url, options);
  };

  const mem = setupHarness({
    initial: {
      roles: defaultRoleDocs(),
      users: {
        guardia: userDoc('guardia', password),
        supervisor: userDoc('supervisor', password)
      },
      settings: {
        accessControl: {
          enabled: true,
          host: '192.168.1.50',
          port: 6722,
          bridgeUrl: BRIDGE_ORIGIN,
          bridgeSecret: '',
          relayChannel: 1,
          pulseMode: 'jog',
          pulseSeconds: 3,
          triggerOn: 'ingreso',
          allowManualOverride: false,
          denyMessage: 'Acceso denegado: no tiene autorización vigente'
        },
        doorsConfig: {
          defaultDoorId: 'principal',
          doors: [
            {
              id: 'principal',
              name: 'Puerta principal',
              active: true,
              relayMode: 'cloud',
              device: {
                driver: 'sr201',
                host: '192.168.1.50',
                port: 6722,
                channel: 1,
                bridgeUrl: BRIDGE_ORIGIN,
                bridgeSecret: ''
              }
            }
          ],
          airlockGroups: []
        }
      }
    }
  });

  const app = express();
  app.use(express.json());
  app.use(require('../routes/auth'));
  app.use(require('../routes/entries'));
  app.get('/__test/state', async (_req, res) => {
    const entriesSnap = await mem.db.collection('entries').get();
    const eventsSnap = await mem.db.collection('accessEvents').get();
    res.json({
      entries: entriesSnap.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
      events: eventsSnap.docs.map((doc) => ({ id: doc.id, ...doc.data() })),
      pulses
    });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.stdout.write(`PORT ${server.address().port}\n`);
}

if (require.main === module && process.env.OFFLINE_QUEUE_TEST_SERVER === '1') {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
