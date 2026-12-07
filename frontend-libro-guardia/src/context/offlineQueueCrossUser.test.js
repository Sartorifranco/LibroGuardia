import React, { useEffect } from 'react';
import http from 'http';
import { spawn } from 'child_process';
import path from 'path';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AuthProvider, useAuth } from './AuthContext';
import { ConfirmProvider } from './ConfirmContext';
import { EntriesProvider, useEntries } from './EntriesContext';
import { OfflineQueueProvider, useOfflineQueue } from './OfflineQueueContext';
import { ToastProvider } from './ToastContext';
import ConnectivityChrome from '../components/ConnectivityChrome';
import * as offlineQueue from '../utils/offlineQueue';

jest.mock('./HubLiveContext', () => ({
  useHubLive: () => ({ subscribe: () => () => {} })
}));

const PLACEHOLDER_PASSWORD = 'placeholder-password';
const SERVER_SCRIPT = path.resolve(
  __dirname,
  '../../../functions/scripts/offlineQueueCrossUserServer.js'
);

/**
 * IndexedDB en memoria. offlineQueue.js es quien transforma el alta:
 * open, add, getAll, get, put y delete. Este sustituto solo cumple esas
 * operaciones de la plataforma, en el orden en que las llama ese módulo.
 */
function installMemoryIndexedDB() {
  const databases = new Map();

  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  function makeDb() {
    const stores = new Map();
    const db = {
      objectStoreNames: {
        contains: (name) => stores.has(name)
      },
      createObjectStore(name) {
        stores.set(name, { records: new Map(), nextIdRef: { current: 1 } });
        return stores.get(name);
      },
      transaction(name) {
        const bucket = stores.get(name);
        const tx = {
          pending: 0,
          completed: false,
          oncomplete: null,
          onerror: null,
          onabort: null
        };
        const finishIfIdle = () => {
          queueMicrotask(() => {
            if (tx.pending === 0 && !tx.completed) {
              tx.completed = true;
              if (typeof tx.oncomplete === 'function') tx.oncomplete();
            }
          });
        };
        const enqueue = (run) => {
          tx.pending += 1;
          queueMicrotask(() => {
            try {
              run();
            } catch (err) {
              if (typeof tx.onerror === 'function') tx.onerror(err);
            }
            tx.pending -= 1;
            finishIfIdle();
          });
        };
        tx.objectStore = () => ({
          add(value) {
            const req = {};
            const id = bucket.nextIdRef.current;
            bucket.nextIdRef.current += 1;
            const record = { ...clone(value), id };
            bucket.records.set(id, record);
            enqueue(() => {
              req.result = id;
              if (typeof req.onsuccess === 'function') req.onsuccess();
            });
            return req;
          },
          getAll() {
            const req = {};
            enqueue(() => {
              req.result = [...bucket.records.values()].map((row) => clone(row));
              if (typeof req.onsuccess === 'function') req.onsuccess();
            });
            return req;
          },
          get(id) {
            const req = {};
            enqueue(() => {
              req.result = clone(bucket.records.get(id));
              if (typeof req.onsuccess === 'function') req.onsuccess();
            });
            return req;
          },
          put(value) {
            const req = {};
            const record = clone(value);
            bucket.records.set(record.id, record);
            enqueue(() => {
              req.result = record.id;
              if (typeof req.onsuccess === 'function') req.onsuccess();
            });
            return req;
          },
          delete(id) {
            const req = {};
            bucket.records.delete(id);
            enqueue(() => {
              req.result = undefined;
              if (typeof req.onsuccess === 'function') req.onsuccess();
            });
            return req;
          }
        });
        return tx;
      },
      close() {}
    };
    return db;
  }

  const indexedDB = {
    open(name) {
      const req = {};
      queueMicrotask(() => {
        let db = databases.get(name);
        if (!db) {
          db = makeDb();
          databases.set(name, db);
          req.result = db;
          if (typeof req.onupgradeneeded === 'function') req.onupgradeneeded();
        }
        req.result = db;
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    },
    deleteDatabase(name) {
      databases.delete(name);
      const req = {};
      queueMicrotask(() => {
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    }
  };

  global.indexedDB = indexedDB;
  if (typeof window !== 'undefined') window.indexedDB = indexedDB;
  return indexedDB;
}

function requestToTestServer(port, method, urlPath, { headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const headerMap = res.headers;
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: {
            get: (name) => {
              const value = headerMap[String(name || '').toLowerCase()];
              return Array.isArray(value) ? value.join(', ') : (value || '');
            }
          },
          text: async () => text,
          json: async () => (text ? JSON.parse(text) : null)
        });
      });
    });
    const onAbort = () => {
      req.destroy(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', reject);
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

const actions = {};

function Binder() {
  const auth = useAuth();
  const entries = useEntries();
  const queue = useOfflineQueue();
  useEffect(() => {
    actions.auth = auth;
    actions.entries = entries;
    actions.queue = queue;
  });
  return <span data-testid="user">{auth.currentUser ? auth.currentUser.id : ''}</span>;
}

function AppTree() {
  return (
    <ConfirmProvider>
      <ToastProvider>
        <AuthProvider>
          <OfflineQueueProvider>
            <EntriesProvider>
              <Binder />
              <ConnectivityChrome />
            </EntriesProvider>
          </OfflineQueueProvider>
        </AuthProvider>
      </ToastProvider>
    </ConfirmProvider>
  );
}

describe('Cola offline de ingresos entre dos sesiones', () => {
  jest.setTimeout(30000);
  let server;
  let port;
  let networkUp;
  let view;

  const readState = async () => {
    const response = await requestToTestServer(port, 'GET', '/__test/state');
    return response.json();
  };

  const setOnline = (online) => {
    networkUp = online;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: online
    });
  };

  beforeAll(async () => {
    installMemoryIndexedDB();
    server = spawn(process.execPath, [SERVER_SCRIPT], {
      cwd: path.resolve(__dirname, '../../../functions'),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME || '',
        OFFLINE_QUEUE_TEST_SERVER: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stderr = [];
    server.stderr.on('data', (chunk) => {
      stderr.push(String(chunk));
      if (stderr.length > 20) stderr.shift();
    });
    port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`El servidor de prueba no anunció el puerto. ${stderr.join('')}`));
      }, 20000);
      let buf = '';
      server.stdout.on('data', (chunk) => {
        buf += String(chunk);
        const match = buf.match(/PORT (\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      server.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`El servidor de prueba terminó (${code}). ${stderr.join('')}`));
      });
    });

    const nodeFetch = global.fetch;
    const forward = (input, init = {}) => {
      if (!networkUp) throw new TypeError('Failed to fetch');
      const raw = typeof input === 'string' ? input : input.url;
      const url = new URL(raw, 'http://127.0.0.1');
      return requestToTestServer(port, init.method || 'GET', `${url.pathname}${url.search}`, {
        headers: init.headers || {},
        body: init.body,
        signal: init.signal
      });
    };
    global.fetch = forward;
    window.fetch = forward;
    global.fetch.nodeFetch = nodeFetch;
  });

  afterAll(() => {
    if (server) server.kill('SIGTERM');
  });

  beforeEach(async () => {
    localStorage.clear();
    setOnline(true);
    await new Promise((resolve) => {
      const req = global.indexedDB.deleteDatabase('lg-offline-queue');
      req.onsuccess = () => resolve();
    });
  });

  afterEach(() => {
    if (view) view.unmount();
    view = null;
  });

  const mount = () => {
    view = render(<AppTree />);
  };

  const loginAs = async (username) => {
    setOnline(true);
    await act(async () => {
      await actions.auth.login(username, PLACEHOLDER_PASSWORD);
    });
    expect(screen.getByTestId('user').textContent).toBe(username);
  };

  test('un guardia en línea no autoriza ni abre por un ingreso manual sin citación', async () => {
    mount();
    await loginAs('guardia');
    const before = await readState();
    const idNumber = '40111001';
    let outcome;
    await act(async () => {
      outcome = await actions.entries.addEntry('personal', {
        movementType: 'ingreso',
        name: 'Persona Sin Citacion',
        idNumber,
        company: 'Ajena',
        destination: 'Planta',
        eventTime: '08:00',
        entrySource: 'manual'
      });
    });
    expect(outcome.status).toBe('saved');
    const after = await readState();
    const rows = after.entries.filter((entry) => entry.idNumber === idNumber);
    expect(rows).toHaveLength(1);
    expect(rows[0].registeredBy).toBe('guardia');
    expect(rows[0].accessAuthorized).toBe(false);
    expect(rows[0].relayTriggered).not.toBe(true);
    expect(after.pulses.length).toBe(before.pulses.length);
  });

  test('el ingreso encolado por el guardia no se registra ni abre la puerta con la sesión del supervisor', async () => {
    mount();
    await loginAs('guardia');
    setOnline(false);
    const idNumber = '40111002';
    const plate = 'ABC102';
    const mobile = 'MOV-102';
    const description = 'Novedad encolada 102';
    let personalOutcome;
    await act(async () => {
      personalOutcome = await actions.entries.addEntry('personal', {
        movementType: 'ingreso',
        name: 'Persona Sin Citacion',
        idNumber,
        company: 'Ajena',
        destination: 'Planta',
        eventTime: '08:00',
        entrySource: 'manual'
      });
      await actions.entries.addEntry('vehiculo', {
        movementType: 'ingreso',
        plate,
        brand: 'X',
        company: 'Ajena',
        driver: 'Nadie'
      });
      await actions.entries.addEntry('flota', {
        movementType: 'ingreso',
        mobile,
        flotaDriver: 'Chofer'
      });
      await actions.entries.addEntry('novedad', { description });
    });
    expect(personalOutcome.status).toBe('queued');
    const queued = await offlineQueue.listPending();
    expect(queued.map((item) => item.payload && item.payload.idNumber).filter(Boolean)).toContain(idNumber);

    const before = await readState();
    expect(before.entries.some((entry) => entry.idNumber === idNumber)).toBe(false);

    await act(async () => {
      actions.auth.logout();
    });
    expect(screen.getByTestId('user').textContent).toBe('');
    setOnline(true);
    window.dispatchEvent(new Event('online'));

    await loginAs('supervisor');
    window.dispatchEvent(new Event('online'));
    await act(async () => {
      await new Promise((resolve) => { setTimeout(resolve, 2000); });
    });

    const after = await readState();
    const personal = after.entries.filter((entry) => entry.idNumber === idNumber);
    const vehicles = after.entries.filter((entry) => entry.plate === plate);
    const fleet = after.entries.filter((entry) => entry.mobile === mobile);
    const notes = after.entries.filter((entry) => entry.description === description);
    expect(personal).toEqual([]);
    expect(vehicles).toEqual([]);
    expect(fleet).toEqual([]);
    expect(notes).toEqual([]);
    expect(after.pulses.length).toBe(before.pulses.length);
    expect(after.events.some((event) => event.idNumber === idNumber && event.username === 'supervisor')).toBe(false);
  });

  test('reintentar un ingreso rechazado no lo manda con la sesión de otro usuario', async () => {
    mount();
    await loginAs('guardia');
    setOnline(false);
    const idNumber = '40111003';
    await act(async () => {
      await actions.entries.addEntry('personal', {
        movementType: 'ingreso',
        name: 'Persona Rechazada',
        idNumber,
        company: 'Ajena',
        destination: 'Planta',
        eventTime: '08:10',
        entrySource: 'manual'
      });
    });
    const pending = await offlineQueue.listPending();
    const item = pending.find((row) => row.payload && row.payload.idNumber === idNumber);
    expect(item).toBeTruthy();
    await offlineQueue.markRejected(item.id, 'rechazo de prueba');
    await act(async () => {
      await actions.queue.refreshCount();
    });

    await act(async () => {
      actions.auth.logout();
    });
    const before = await readState();
    await loginAs('supervisor');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
      await new Promise((resolve) => { setTimeout(resolve, 2000); });
    });
    const after = await readState();
    expect(after.entries.filter((entry) => entry.idNumber === idNumber)).toEqual([]);
    expect(after.pulses.length).toBe(before.pulses.length);
  });
});
