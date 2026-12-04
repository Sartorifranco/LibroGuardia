const { db, FieldValue } = require('./firestore');
const { PERMISSION_KEYS, DEFAULT_ROLE_PERMISSIONS, resolvePermissions } = require('./permissions');

const DASHBOARD_PROFILES = ['monitoreo', 'guardia', 'supervisor', 'admin', 'operational'];

const SYSTEM_ROLE_META = {
  monitoreo: {
    label: 'Monitoreo',
    description: 'Portón de vehículos livianos, directivos, clientes y grúas. Autorización de vehículos y novedades.',
    dashboardProfile: 'monitoreo',
    sortOrder: 1
  },
  guardia: {
    label: 'Guardia',
    description: 'Portón de unidades blindadas y acceso principal a planta. Personal, molinete y novedades.',
    dashboardProfile: 'guardia',
    sortOrder: 2
  },
  supervisor: {
    label: 'Supervisor',
    description: 'Operación completa de guardia y monitoreo, gestión de maestros y usuarios. Sin configuración técnica.',
    dashboardProfile: 'supervisor',
    sortOrder: 3
  },
  admin: {
    label: 'Administrador',
    description: 'Acceso total al sistema incluyendo configuración técnica.',
    dashboardProfile: 'admin',
    sortOrder: 4
  },
  'empleado-visitas': {
    label: 'Empleado — visitas',
    description: 'Puede cargar visitas ya autorizadas y ver las propias.',
    dashboardProfile: 'operational',
    sortOrder: 20
  },
  'empleado-solicitar-visitas': {
    label: 'Empleado — solicitar visitas',
    description: 'Solo solicita visitas; un admin/supervisor debe aprobarlas.',
    dashboardProfile: 'operational',
    sortOrder: 21
  },
  responsable: {
    label: 'Responsable de empresa',
    description: 'Aprueba los ingresos que le piden de su empresa. No puede aprobar lo que pidió él mismo.',
    dashboardProfile: 'operational',
    sortOrder: 22
  }
};

const slugifyRoleId = (value = '') => String(value)
  .trim()
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '')
  .slice(0, 48);

const roleToJSON = (doc) => {
  const data = doc.data();
  return {
    id: doc.id,
    label: data.label || doc.id,
    description: data.description || '',
    permissions: Array.isArray(data.permissions) ? data.permissions : [],
    dashboardProfile: data.dashboardProfile || 'operational',
    isSystem: data.isSystem === true,
    sortOrder: Number(data.sortOrder) || 99,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null
  };
};

const sanitizePermissions = (permissions = []) => {
  if (!Array.isArray(permissions)) return [];
  return [...new Set(permissions.filter((perm) => PERMISSION_KEYS.includes(perm)))];
};

const getRoleTemplatesFromFirestore = async () => {
  const roles = await listRoles();
  const templates = { ...DEFAULT_ROLE_PERMISSIONS };
  roles.forEach((role) => {
    templates[role.id] = role.permissions;
  });
  return templates;
};

const listRoles = async () => {
  const snap = await db.collection('roles').orderBy('sortOrder').get();
  if (!snap.empty) {
    return snap.docs.map(roleToJSON);
  }
  await seedSystemRoles();
  const seeded = await db.collection('roles').orderBy('sortOrder').get();
  return seeded.docs.map(roleToJSON);
};

const seedSystemRoles = async () => {
  const batch = db.batch();
  Object.entries(SYSTEM_ROLE_META).forEach(([id, meta]) => {
    const ref = db.collection('roles').doc(id);
    batch.set(ref, {
      label: meta.label,
      description: meta.description,
      permissions: sanitizePermissions(DEFAULT_ROLE_PERMISSIONS[id] || []),
      dashboardProfile: meta.dashboardProfile,
      isSystem: true,
      sortOrder: meta.sortOrder,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
  await batch.commit();

  const legacySnap = await db.collection('settings').doc('rolePermissions').get();
  if (legacySnap.exists) {
    const legacy = legacySnap.data() || {};
    const updateBatch = db.batch();
    Object.entries(legacy).forEach(([roleId, permissions]) => {
      if (!Array.isArray(permissions)) return;
      const ref = db.collection('roles').doc(roleId);
      updateBatch.set(ref, {
        permissions: sanitizePermissions(permissions),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await updateBatch.commit();
  }
};

const getRoleById = async (roleId) => {
  const snap = await db.collection('roles').doc(roleId).get();
  if (!snap.exists) return null;
  return roleToJSON(snap);
};

const roleExists = async (roleId) => {
  const snap = await db.collection('roles').doc(roleId).get();
  return snap.exists;
};

const countUsersWithRole = async (roleId) => {
  const snap = await db.collection('users').where('role', '==', roleId).limit(1).get();
  return snap.size;
};

/** true si todos los permisos del rol destino están incluidos en los del actor. */
const isPermissionSubset = (targetPermissions = [], actorPermissions = []) => {
  const actorSet = new Set(Array.isArray(actorPermissions) ? actorPermissions : []);
  return (Array.isArray(targetPermissions) ? targetPermissions : []).every((p) => actorSet.has(p));
};

const forbiddenError = (message) => {
  const err = new Error(message);
  err.status = 403;
  return err;
};

/**
 * Permisos efectivos del actor leídos dentro de la transacción (doc del usuario + doc de su rol),
 * nunca del JWT: si cualquiera de los dos cambia antes del commit, Firestore reintenta.
 * @param {{id:string, role?:string}} actor
 * @returns {Promise<{unrestricted:boolean, permissions:string[]}>}
 */
const readActorPermissionsInTx = async (tx, actor) => {
  const actorId = String(actor?.id || '');
  if (!actorId) throw forbiddenError('Acceso denegado: sesión inválida.');
  const userSnap = await tx.get(db.collection('users').doc(actorId));
  if (!userSnap.exists) throw forbiddenError('Acceso denegado: usuario no encontrado.');
  const userData = userSnap.data() || {};
  if (userData.active === false) throw forbiddenError('Acceso denegado: usuario desactivado.');
  const roleId = String(userData.role || '');
  if (actor.role !== undefined && String(actor.role) !== roleId) {
    throw forbiddenError('Tu rol cambió. Cerrá sesión y volvé a entrar.');
  }
  if (roleId === 'admin') return { unrestricted: true, permissions: [] };

  let templates = DEFAULT_ROLE_PERMISSIONS;
  if (roleId) {
    const roleSnap = await tx.get(db.collection('roles').doc(roleId));
    if (roleSnap.exists) templates = { [roleId]: (roleSnap.data() || {}).permissions };
  }
  return {
    unrestricted: false,
    permissions: resolvePermissions(roleId, userData.permissions || [], templates)
  };
};

/** Un no-admin solo puede sumar a un rol permisos que él mismo tiene (puede reenviar o quitar los demás). */
const assertCanGrantPermissions = (actorCtx, currentPermissions, nextPermissions) => {
  if (actorCtx.unrestricted) return;
  const current = new Set(Array.isArray(currentPermissions) ? currentPermissions : []);
  const added = nextPermissions.filter((perm) => !current.has(perm));
  if (!isPermissionSubset(added, actorCtx.permissions)) {
    throw forbiddenError('No podés otorgar permisos que no tenés.');
  }
};

/**
 * @param {object} input
 * @param {{actor?: {id:string, role?:string}}} [options] quien actúa en nombre de un usuario
 *   (rutas HTTP) debe pasar `actor`; sin actor solo lo usan altas internas con permisos fijos.
 */
const createRole = async ({ id, label, description, permissions, dashboardProfile }, { actor } = {}) => {
  const roleId = slugifyRoleId(id || label);
  if (!roleId) throw new Error('Identificador de rol inválido');
  if (SYSTEM_ROLE_META[roleId]) throw new Error('Ese identificador está reservado para un rol del sistema');

  const profile = DASHBOARD_PROFILES.includes(dashboardProfile) ? dashboardProfile : 'operational';
  const data = {
    label: String(label || roleId).trim(),
    description: String(description || '').trim(),
    permissions: sanitizePermissions(permissions),
    dashboardProfile: profile,
    isSystem: false,
    sortOrder: 50,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
  const ref = db.collection('roles').doc(roleId);

  if (actor) {
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      const actorCtx = await readActorPermissionsInTx(tx, actor);
      if (existing.exists) throw new Error('Ya existe un rol con ese identificador');
      assertCanGrantPermissions(actorCtx, [], data.permissions);
      tx.set(ref, data);
    });
    return { id: roleId, ...data };
  }

  const existing = await ref.get();
  if (existing.exists) throw new Error('Ya existe un rol con ese identificador');
  await ref.set(data);
  return { id: roleId, ...data };
};

const buildRoleUpdates = ({ label, description, permissions, dashboardProfile }) => {
  const updates = { updatedAt: FieldValue.serverTimestamp() };
  if (label !== undefined) updates.label = String(label).trim();
  if (description !== undefined) updates.description = String(description).trim();
  if (permissions !== undefined) updates.permissions = sanitizePermissions(permissions);
  if (dashboardProfile !== undefined) {
    updates.dashboardProfile = DASHBOARD_PROFILES.includes(dashboardProfile)
      ? dashboardProfile
      : 'operational';
  }
  return updates;
};

/** Mismo contrato de `actor` que createRole. */
const updateRole = async (roleId, input, { actor } = {}) => {
  const ref = db.collection('roles').doc(roleId);
  const updates = buildRoleUpdates(input || {});

  if (actor) {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const actorCtx = await readActorPermissionsInTx(tx, actor);
      if (!snap.exists) throw new Error('Rol no encontrado');
      if (updates.permissions !== undefined) {
        assertCanGrantPermissions(actorCtx, (snap.data() || {}).permissions, updates.permissions);
      }
      tx.update(ref, updates);
    });
  } else {
    const snap = await ref.get();
    if (!snap.exists) throw new Error('Rol no encontrado');
    await ref.update(updates);
  }

  const updated = await ref.get();
  return roleToJSON(updated);
};

/**
 * Escribe la matriz { roleId: [permisos] } en una sola transacción: si algún rol no existe
 * o pide un permiso que el actor no puede otorgar, no se escribe ninguno.
 * @returns {Promise<Record<string, string[]>>} permisos guardados por rol
 */
const setRolePermissionsMatrix = async (roles, { actor }) => {
  if (!actor) throw new Error('Falta el actor');
  const entries = Object.entries(roles || {})
    .filter(([, permissions]) => Array.isArray(permissions))
    .map(([roleId, permissions]) => [roleId, sanitizePermissions(permissions)]);

  return db.runTransaction(async (tx) => {
    const refs = entries.map(([roleId]) => db.collection('roles').doc(roleId));
    const snaps = [];
    for (const ref of refs) snaps.push(await tx.get(ref));
    const actorCtx = await readActorPermissionsInTx(tx, actor);

    const sanitized = {};
    entries.forEach(([roleId, permissions], i) => {
      if (!snaps[i].exists) {
        const err = new Error(`Rol inexistente: ${roleId}. Creá el rol primero en Roles.`);
        err.status = 400;
        throw err;
      }
      assertCanGrantPermissions(actorCtx, (snaps[i].data() || {}).permissions, permissions);
      sanitized[roleId] = permissions;
    });

    entries.forEach(([roleId], i) => {
      tx.set(refs[i], {
        permissions: sanitized[roleId],
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    tx.set(db.collection('settings').doc('rolePermissions'), sanitized, { merge: true });
    return sanitized;
  });
};

const deleteRole = async (roleId) => {
  const snap = await db.collection('roles').doc(roleId).get();
  if (!snap.exists) throw new Error('Rol no encontrado');
  if (snap.data().isSystem) throw new Error('No se puede eliminar un rol del sistema');

  const usersCount = await countUsersWithRole(roleId);
  if (usersCount > 0) throw new Error('No se puede eliminar un rol asignado a usuarios');

  await db.collection('roles').doc(roleId).delete();
  return { id: roleId };
};

const listValidRoleIds = async () => {
  const roles = await listRoles();
  return roles.map((role) => role.id);
};

/**
 * ¿Puede el actor crear/editar/eliminar usuarios con el rol destino (o asignarlo)?
 * Admin: siempre. Perfil supervisor: guardia/monitoreo o roles no-sistema, y solo si los
 * permisos del rol destino son un subconjunto de los permisos efectivos del actor
 * (no puede otorgar más de lo que tiene).
 * @param {string[]|null} actorPermissions permisos efectivos del actor (rol + personalizados);
 *   si no se pasan, se usan los del rol del actor.
 */
const canManageTargetRole = async (actorRoleId, targetRoleId, actorPermissions = null) => {
  if (actorRoleId === 'admin') return true;
  const actor = await getRoleById(actorRoleId);
  const target = await getRoleById(targetRoleId);
  if (!actor || !target) return false;
  if (target.id === 'admin') return false;
  if (actor.dashboardProfile === 'supervisor') {
    const allowedKind = ['monitoreo', 'guardia'].includes(target.id) || !target.isSystem;
    if (!allowedKind) return false;
    const effective = Array.isArray(actorPermissions) ? actorPermissions : actor.permissions;
    return isPermissionSubset(target.permissions, effective);
  }
  return false;
};

module.exports = {
  DASHBOARD_PROFILES,
  SYSTEM_ROLE_META,
  slugifyRoleId,
  listRoles,
  getRoleById,
  roleExists,
  createRole,
  updateRole,
  setRolePermissionsMatrix,
  deleteRole,
  listValidRoleIds,
  getRoleTemplatesFromFirestore,
  canManageTargetRole,
  isPermissionSubset,
  seedSystemRoles
};
