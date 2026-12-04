const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, FieldValue } = require('./firestore');
const { seedSystemRoles } = require('./roles');
const { validateNewPassword } = require('./lib/changePassword');

/**
 * Sin contraseñas en el repo: la inicial la pasa quien instala (fuera de banda).
 * Si no se pasa ninguna, cada cuenta toma `password`, aleatoria por proceso:
 * nunca se devuelve ni se guarda en claro, así que esa cuenta no sirve hasta
 * que un administrador le asigne una.
 */
const randomInitialPassword = () => crypto.randomBytes(24).toString('base64url');

const INITIAL_USERS = [
  {
    username: 'sistemas.ti@bacarsa.com.ar',
    role: 'admin',
    label: 'Admin Sistemas TI'
  },
  {
    username: 'admin@bacarsa.com.ar',
    role: 'admin',
    label: 'Admin Bacar'
  },
  {
    username: 'prueba.monitoreo',
    role: 'monitoreo',
    label: 'Prueba Monitoreo'
  },
  {
    username: 'prueba.guardia',
    role: 'guardia',
    label: 'Prueba Guardia'
  },
  {
    username: 'prueba.supervisor',
    role: 'supervisor',
    label: 'Prueba Supervisor'
  }
].map((user) => ({ ...user, password: randomInitialPassword() }));

const normalizeUsername = (value = '') => String(value).trim().toLowerCase();

/**
 * Crea el usuario solo si no existe. Nunca resetea la contraseña (ni el rol)
 * de un usuario existente: re-ejecutar el bootstrap no debe permitir tomar
 * cuentas con contraseñas conocidas.
 * Los usuarios creados acá quedan con mustChangePassword: hasta cambiarla, la
 * sesión solo sirve para POST /api/auth/change-password.
 */
const createUserIfMissing = async (user, initialPassword) => {
  const username = normalizeUsername(user.username);
  const ref = db.collection('users').doc(username);
  const existing = await ref.get();
  if (existing.exists) {
    return { username, role: existing.data()?.role || user.role, created: false };
  }
  const passwordHash = await bcrypt.hash(initialPassword || user.password, 10);
  await ref.set({
    username,
    password: passwordHash,
    role: user.role,
    active: true,
    mustChangePassword: true,
    passwordVersion: 1,
    displayName: user.label || username,
    updatedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp()
  });
  return { username, role: user.role, created: true };
};

/** @returns {string|null} mensaje de error o null si sirve para todas las cuentas iniciales */
const validateInitialPassword = (initialPassword) => {
  if (typeof initialPassword !== 'string' || !initialPassword) {
    return 'Falta la contraseña inicial (initialPassword).';
  }
  for (const user of INITIAL_USERS) {
    const error = validateNewPassword(initialPassword, { username: user.username });
    if (error) return error;
  }
  return null;
};

/**
 * @param {{ initialPassword?: string }} [options] contraseña inicial provista por
 *   quien instala; sin ella, cada cuenta nueva queda con una aleatoria no publicada.
 */
const seedInitialUsers = async ({ initialPassword } = {}) => {
  if (initialPassword !== undefined) {
    const error = validateInitialPassword(initialPassword);
    if (error) {
      const err = new Error(error);
      err.status = 400;
      throw err;
    }
  }
  await seedSystemRoles();
  const results = [];
  for (const user of INITIAL_USERS) {
    results.push(await createUserIfMissing(user, initialPassword));
  }
  await db.collection('settings').doc('bootstrap').set({
    completed: true,
    completedAt: FieldValue.serverTimestamp(),
    userCount: results.length
  }, { merge: true });
  return results;
};

const isBootstrapCompleted = async () => {
  const snap = await db.collection('settings').doc('bootstrap').get();
  return snap.exists && snap.data().completed === true;
};

module.exports = {
  INITIAL_USERS,
  validateInitialPassword,
  seedInitialUsers,
  isBootstrapCompleted
};
