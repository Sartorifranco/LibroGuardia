const DB_NAME = 'lg-offline-queue';
const STORE = 'pending';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB no disponible'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Error abriendo IndexedDB'));
  });
}

function runRequest(mode, run) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let result;
    try {
      const req = run(store);
      req.onsuccess = () => {
        result = req.result;
      };
      req.onerror = () => {
        reject(req.error || new Error('Error IndexedDB'));
      };
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => {
      db.close();
      resolve(result);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Error en transacción IndexedDB'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('Transacción abortada'));
    };
  }));
}

const normalizeOwner = (ownerId) => (ownerId == null ? '' : String(ownerId).trim());

/**
 * Encola un ítem pendiente a nombre del usuario que lo cargó. Retorna el id asignado.
 * Solo ese usuario lo puede enviar después: la cola es del navegador, no de la sesión.
 */
export async function enqueue({ type, payload, createdAt, ownerId } = {}) {
  const owner = normalizeOwner(ownerId);
  if (!owner) {
    throw new Error('No hay sesión activa para guardar el registro');
  }
  return runRequest('readwrite', (store) => store.add({
    type: type || 'entry',
    payload: payload || {},
    ownerId: owner,
    createdAt: createdAt || Date.now(),
    status: 'pending'
  }));
}

async function listAll() {
  const items = await runRequest('readonly', (store) => store.getAll());
  return items || [];
}

/** Lista todos los ítems no rechazados, de cualquier usuario. No usar para enviar. */
export async function listPending() {
  const items = await listAll();
  return items.filter((item) => item.status !== 'rejected');
}

/** Lista los ítems de ese usuario que todavía se pueden enviar con su sesión. */
export async function listPendingFor(ownerId) {
  const owner = normalizeOwner(ownerId);
  if (!owner) return [];
  const items = await listPending();
  return items.filter((item) => item.ownerId === owner);
}

/**
 * Lista ítems que hay que mostrar al guardia porque no se van a enviar solos:
 * los que el servidor rechazó y los viejos que no tienen usuario asociado.
 */
export async function listRejected() {
  const items = await listAll();
  return items.filter((item) => item.status === 'rejected' || !item.ownerId);
}

/** Elimina un ítem por id. */
export async function remove(id) {
  await runRequest('readwrite', (store) => store.delete(id));
  return true;
}

/**
 * Actualiza un ítem. El mutador recibe el registro actual y devuelve el nuevo,
 * o null para dejarlo como está (en ese caso se resuelve null).
 */
export function updateItem(id, mutator) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    let next = null;
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const item = getReq.result;
      if (!item) return;
      next = mutator(item) || null;
      if (!next) return;
      const putReq = store.put(next);
      putReq.onerror = () => reject(putReq.error || new Error('Error al actualizar la cola'));
    };
    getReq.onerror = () => reject(getReq.error || new Error('Error al leer la cola'));
    tx.oncomplete = () => {
      db.close();
      resolve(next);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Error en transacción IndexedDB'));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error || new Error('Transacción abortada'));
    };
  }));
}

/** Marca un ítem como rechazado por el servidor, sin borrarlo. */
export function markRejected(id, reason) {
  const rejectReason = String(reason || 'El servidor no aceptó el registro').trim();
  return updateItem(id, (item) => ({
    ...item,
    status: 'rejected',
    rejectReason,
    rejectedAt: Date.now()
  }));
}

/**
 * Vuelve a dejar un ítem rechazado listo para enviar, solo si lo cargó ese usuario.
 * Resuelve null si el ítem no existe o es de otro usuario.
 */
export function markPending(id, ownerId) {
  const owner = normalizeOwner(ownerId);
  if (!owner) return Promise.resolve(null);
  return updateItem(id, (item) => (item.ownerId === owner
    ? {
      ...item,
      status: 'pending',
      rejectReason: '',
      rejectedAt: null
    }
    : null));
}

/** Cantidad de ítems de ese usuario que todavía se pueden enviar (los rechazados no cuentan). */
export async function count(ownerId) {
  const items = await listPendingFor(ownerId);
  return items.length;
}

const TYPE_LABELS = {
  personal: 'Personal',
  vehiculo: 'Vehículo',
  flota: 'Flota',
  novedad: 'Novedad'
};

/** Texto corto para mostrar un ítem de la cola al guardia. */
export function describeQueuedItem(item = {}) {
  const payload = item.payload || {};
  const type = payload.type || item.type;
  const label = TYPE_LABELS[type] || 'Registro';
  const key = payload.name
    || payload.plate
    || payload.mobile
    || payload.idNumber
    || (payload.description ? String(payload.description).slice(0, 40) : '');
  return { label, key: key ? String(key) : '' };
}
