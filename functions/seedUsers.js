const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, FieldValue } = require('./firestore');
const { seedSystemRoles } = require('./roles');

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
  }
];

/** Cuentas del banco de pruebas: solo se crean si se piden explícitamente. */
const TEST_USERS = [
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
];

const normalizeUsername = (value = '') => String(value).trim().toLowerCase();

/** Contraseña de un solo uso, distinta por cuenta y por instalación. */
const generateInitialPassword = () => crypto.randomBytes(18).toString('base64url');

/**
 * Crea el usuario solo si no existe. Nunca resetea la contraseña (ni el rol)
 * de un usuario existente: re-ejecutar el bootstrap no debe permitir tomar
 * cuentas existentes.
 * La contraseña inicial se genera al azar, se devuelve una sola vez y la cuenta
 * queda con mustChangePassword: hasta cambiarla, el login solo sirve para eso.
 */
const createUserIfMissing = async (user) => {
  const username = normalizeUsername(user.username);
  const ref = db.collection('users').doc(username);
  const existing = await ref.get();
  if (existing.exists) {
    return { username, role: existing.data()?.role || user.role, created: false };
  }
  const initialPassword = generateInitialPassword();
  const passwordHash = await bcrypt.hash(initialPassword, 10);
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
  return { username, role: user.role, created: true, initialPassword };
};

const seedInitialUsers = async ({ includeTestUsers = false } = {}) => {
  await seedSystemRoles();
  const users = includeTestUsers ? [...INITIAL_USERS, ...TEST_USERS] : INITIAL_USERS;
  const results = [];
  for (const user of users) {
    results.push(await createUserIfMissing(user));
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
  TEST_USERS,
  seedInitialUsers,
  isBootstrapCompleted
};
