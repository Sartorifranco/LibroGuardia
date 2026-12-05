/**
 * Versión de contraseña para invalidar JWTs al reset/cambio.
 * Cada request compara el token contra el doc del usuario en Firestore: no hay
 * cache en memoria porque cada instancia de Cloud Functions tendría el suyo y
 * una contraseña cambiada, una cuenta desactivada o un rol rebajado seguirían
 * valiendo en las demás hasta que venciera.
 */

const SESSION_PASSWORD_CHANGED_MESSAGE =
  'Tu sesión expiró porque la contraseña fue actualizada, iniciá sesión de nuevo';

const USER_INACTIVE_MESSAGE =
  'Su cuenta ha sido deshabilitada. Contacte a un administrador.';

const isUserActive = (userData = {}) => userData.active !== false;

const getPasswordVersion = (userData = {}) => {
  const n = Number(userData.passwordVersion);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
};

const nextPasswordVersion = (userData = {}) => getPasswordVersion(userData) + 1;

/**
 * Lee versión + estado activo desde Firestore.
 * @returns {Promise<{version:number, active:boolean, data:object}|null>} null si el usuario no existe
 */
const resolveUserAuthState = async (db, userId) => {
  const key = String(userId || '');
  if (!key) return null;
  const snap = await db.collection('users').doc(key).get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  return { version: getPasswordVersion(data), active: isUserActive(data), data };
};

/**
 * Resuelve la versión actual desde Firestore.
 * @returns {Promise<number|null>} null si el usuario no existe
 */
const resolvePasswordVersion = async (db, userId) => {
  const state = await resolveUserAuthState(db, userId);
  return state ? state.version : null;
};

/**
 * Valida el token contra el doc actual del usuario.
 * @returns {Promise<{version:number, active:boolean, data:object}>} el doc leído, para no volver a leerlo
 */
const assertTokenPasswordVersion = async (db, tokenPayload = {}) => {
  const userId = tokenPayload.id;
  if (!userId) {
    const err = new Error('Token no válido');
    err.status = 401;
    throw err;
  }

  const state = await resolveUserAuthState(db, userId);
  if (!state) {
    const err = new Error('Token no válido');
    err.status = 401;
    throw err;
  }

  // Usuario desactivado: se rechaza para todos los roles (admin incluido).
  if (state.active === false) {
    const err = new Error(USER_INACTIVE_MESSAGE);
    err.status = 401;
    err.code = 'USER_INACTIVE';
    throw err;
  }

  const tokenVersion = getPasswordVersion({
    passwordVersion: tokenPayload.passwordVersion
  });

  if (tokenVersion !== state.version) {
    const err = new Error(SESSION_PASSWORD_CHANGED_MESSAGE);
    err.status = 401;
    err.code = 'PASSWORD_VERSION_MISMATCH';
    throw err;
  }

  return state;
};

/** Solo tests. Ya no hay cache que limpiar; se conserva porque los tests lo llaman. */
const _clearPasswordVersionCacheForTests = () => {};

module.exports = {
  SESSION_PASSWORD_CHANGED_MESSAGE,
  USER_INACTIVE_MESSAGE,
  isUserActive,
  getPasswordVersion,
  nextPasswordVersion,
  resolveUserAuthState,
  resolvePasswordVersion,
  assertTokenPasswordVersion,
  _clearPasswordVersionCacheForTests
};
