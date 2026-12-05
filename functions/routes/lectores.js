/**
 * CRUD admin de lectores físicos + heartbeat del door-reader-bridge.
 *
 * Router propio (mismo criterio que empresasDestinos.js): dominio de
 * infraestructura de campo, no mezclar con access.js (control de acceso /
 * hardware SR201) ni masterData.
 */

const express = require('express');
const { auth, requirePermission } = require('../middleware/auth');
const { logAdminAction } = require('../lib/auditLog');
const { db } = require('../firestore');
const { clearLoginFailures } = require('../lib/loginRateLimit');
const {
  listLectores,
  createLector,
  updateLector,
  deleteLector,
  regenerateCredentials,
  buildConfigForDownload,
  touchHeartbeat,
  claimForceResync,
  requestForceResync,
  resolveAuthUsername,
  resolveApiBaseUrl,
  resolveConnectionStatus,
  getLectorById,
  listDoorIdsForKioskUser,
  KIOSK_ROLE_ID
} = require('../lib/lectores');
const { createPairingCode } = require('../lib/lectorPairing');
const { resolveLectorHealth } = require('../lib/stationHealth');

/** Estado para la UI: 'en línea' solo con heartbeat fresco y lector/relé OK. */
const withHealth = (lector, now = Date.now()) => {
  const health = resolveLectorHealth(lector, now);
  return {
    ...lector,
    connectionStatus: health.connectionStatus,
    connectionReason: health.reason
  };
};

/**
 * Si el lector ya está en una estación, avisar antes de instalarlo en otra:
 * el canje regenera la contraseña y la estación anterior deja de funcionar.
 */
const describePairingRebind = async (lectorId) => {
  try {
    const lector = await getLectorById(lectorId);
    const previousEstacionId = String(lector?.estacionId || '').trim();
    if (!previousEstacionId) return null;
    let nombre = previousEstacionId;
    try {
      const { getEstacionById } = require('../lib/estaciones');
      const estacion = await getEstacionById(previousEstacionId);
      if (estacion?.nombre) nombre = estacion.nombre;
    } catch (_err) {
      // sin nombre: se usa el id
    }
    return {
      previousEstacionId,
      previousEstacionNombre: nombre,
      warning: `Esta puerta ya está instalada en la estación "${nombre}". `
        + 'Si usás este código en otra PC, esa estación deja de abrir esta puerta.'
    };
  } catch (err) {
    console.error('[lectores] No se pudo verificar la estación previa', err?.message || err);
    return null;
  }
};

const router = express.Router();

router.get('/api/admin/lectores', auth, requirePermission('lectores.manage'), async (_req, res) => {
  try {
    const lectores = await listLectores();
    const now = Date.now();
    res.json({
      lectores: lectores.map((l) => withHealth(l, now))
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Error al listar lectores' });
  }
});

router.post('/api/admin/lectores', auth, requirePermission('lectores.manage'), async (req, res) => {
  try {
    const apiBaseUrl = resolveApiBaseUrl(req);
    const result = await createLector(req.body || {}, { apiBaseUrl });
    logAdminAction({
      req,
      action: 'lector.create',
      targetType: 'lector',
      targetId: result.lector.id,
      after: { ...result.lector, usuarioSistemaId: result.username }
    }).catch(() => {});
    res.status(201).json({
      message: 'Lector creado. Guardá la contraseña: no se volverá a mostrar.',
      lector: {
        ...result.lector,
        connectionStatus: 'offline'
      },
      password: result.password,
      config: result.config
    });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || 'Error al crear lector',
      code: err.code
    });
  }
});

router.put('/api/admin/lectores/:id', auth, requirePermission('lectores.manage'), async (req, res) => {
  try {
    const { before, lector, previousEstacionId, warning } = await updateLector(req.params.id, req.body || {});
    logAdminAction({
      req,
      action: 'lector.update',
      targetType: 'lector',
      targetId: lector.id,
      before,
      after: lector
    }).catch(() => {});
    res.json({
      message: 'Lector actualizado. Si cambiaste puerta/readerId, actualizá el JSON en la mini PC.',
      lector: withHealth(lector),
      ...(previousEstacionId ? { previousEstacionId, warning } : {})
    });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || 'Error al actualizar lector',
      code: err.code
    });
  }
});

router.delete('/api/admin/lectores/:id', auth, requirePermission('lectores.manage'), async (req, res) => {
  try {
    const before = await deleteLector(req.params.id);
    logAdminAction({
      req,
      action: 'lector.delete',
      targetType: 'lector',
      targetId: before.id,
      before
    }).catch(() => {});
    res.json({ message: 'Lector y usuario de sistema eliminados', id: before.id });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message || 'Error al eliminar lector' });
  }
});

router.post(
  '/api/admin/lectores/:id/regenerate-credentials',
  auth,
  requirePermission('lectores.manage'),
  async (req, res) => {
    try {
      const apiBaseUrl = resolveApiBaseUrl(req);
      const result = await regenerateCredentials(req.params.id, { apiBaseUrl });
      logAdminAction({
        req,
        action: 'lector.regenerate_credentials',
        targetType: 'lector',
        targetId: result.lector.id,
        after: { usuarioSistemaId: result.lector.usuarioSistemaId }
      }).catch(() => {});
      res.json({
        message: 'Credenciales regeneradas. La contraseña anterior ya no sirve. Guardá la nueva: no se volverá a mostrar.',
        lector: result.lector,
        password: result.password,
        config: result.config,
        ...(result.previousEstacionId
          ? { previousEstacionId: result.previousEstacionId, warning: result.warning }
          : {})
      });
    } catch (err) {
      res.status(err.status || 500).json({ message: err.message || 'Error al regenerar credenciales' });
    }
  }
);

/** Config sin password (para re-descarga). Password solo en create/regenerate. */
router.get('/api/admin/lectores/:id/config', auth, requirePermission('lectores.manage'), async (req, res) => {
  try {
    const apiBaseUrl = resolveApiBaseUrl(req);
    const config = await buildConfigForDownload(req.params.id, { apiBaseUrl, includePassword: false });
    res.json({
      message: 'Config sin contraseña. Si la perdiste, usá Regenerar credenciales.',
      config
    });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message || 'Error al armar config' });
  }
});

/**
 * Código de emparejamiento de 6 dígitos (10 min, un solo uso).
 * La mini PC lo canjea en POST /api/auth/pairing-exchange.
 */
router.post(
  '/api/admin/lectores/:id/pairing-code',
  auth,
  requirePermission('lectores.manage'),
  async (req, res) => {
    try {
      const result = await createPairingCode(req.params.id);
      const rebind = await describePairingRebind(req.params.id);
      logAdminAction({
        req,
        action: 'lector.pairing_code',
        targetType: 'lector',
        targetId: result.lectorId,
        after: { expiresAt: result.expiresAt }
      }).catch(() => {});
      res.json({
        message: 'Código generado. Válido 10 minutos, un solo uso.',
        ...result,
        ...(rebind || {})
      });
    } catch (err) {
      res.status(err.status || 500).json({
        message: err.message || 'Error al generar código',
        code: err.code
      });
    }
  }
);

/**
 * Limpia el bloqueo por intentos fallidos del usuario kiosk de este lector.
 */
router.post(
  '/api/admin/lectores/:id/clear-login-failures',
  auth,
  requirePermission('lectores.manage'),
  async (req, res) => {
    try {
      const lector = await getLectorById(req.params.id);
      const username = String(lector.usuarioSistemaId || '').trim().toLowerCase();
      if (!username) {
        return res.status(400).json({ message: 'El lector no tiene usuario de sistema' });
      }
      const userSnap = await db.collection('users').doc(username).get();
      if (!userSnap.exists || (userSnap.data() || {}).role !== KIOSK_ROLE_ID) {
        return res.status(403).json({
          message: 'El usuario de este lector no es una cuenta de estación: destrabalo desde Usuarios.'
        });
      }
      await clearLoginFailures(db, { username, technical: true });
      logAdminAction({
        req,
        action: 'lector.clear_login_failures',
        targetType: 'lector',
        targetId: lector.id,
        after: { username }
      }).catch(() => {});
      res.json({
        message: `Se destrabaron los intentos de login de “${username}”. Ya puede volver a autenticarse.`,
        username,
        lectorId: lector.id
      });
    } catch (err) {
      res.status(err.status || 500).json({
        message: err.message || 'Error al destrabar login',
        code: err.code
      });
    }
  }
);

/**
 * Pide a la estación que refresque la allowlist offline de inmediato
 * (la PC lo toma en el poll de ~2 s, no en el heartbeat de 5 min).
 */
router.post(
  '/api/admin/lectores/:id/force-resync',
  auth,
  requirePermission('lectores.manage'),
  async (req, res) => {
    try {
      const lector = await requestForceResync(req.params.id);
      logAdminAction({
        req,
        action: 'lector.force_resync',
        targetType: 'lector',
        targetId: lector.id,
        after: { forceResync: true }
      }).catch(() => {});
      res.json({
        message: 'Resincronización pedida. La mini PC la aplica en unos segundos (poll ~2 s) y reporta la lista al instante.',
        lector: withHealth(lector)
      });
    } catch (err) {
      res.status(err.status || 500).json({
        message: err.message || 'Error al pedir resincronización',
        code: err.code
      });
    }
  }
);

/**
 * Heartbeat del door-reader-bridge (usuario kiosk).
 * Solo actualiza ultimaConexion — sin disparar relé ni parsear lecturas.
 * Incluye forceResync (one-shot) si el admin pidió refrescar la allowlist offline.
 */
router.post('/api/lectores/heartbeat', auth, async (req, res) => {
  try {
    // Preferir username del JWT (no el id interno). Ver resolveAuthUsername.
    const username = resolveAuthUsername(req.user);
    const lector = await touchHeartbeat({
      username,
      lectorId: req.body?.lectorId || null,
      doorId: req.body?.doorId || null,
      readerId: req.body?.readerId || null,
      serialPort: req.body?.serialPort || req.body?.puertoDetectado || null,
      inputMode: req.body?.inputMode || req.body?.inputModeDetectado || null,
      allowlistGeneratedAt: req.body?.allowlistGeneratedAt,
      allowlistEntryCount: req.body?.allowlistEntryCount,
      healthReport: req.body || null
    });

    let pendingOpens = [];
    let pendingOpensError = null;
    const doorId = String(req.body?.doorId || lector.doorId || '').trim();
    if (doorId && req.body?.claimPendingOpens !== false) {
      try {
        // Solo puertas vinculadas a ESTE usuario (si no, 403 en la lib y la cola queda intacta).
        const allowedDoorIds = await listDoorIdsForKioskUser(username);
        const { claimPendingLocalOpens } = require('../lib/pendingLocalOpens');
        const claimed = await claimPendingLocalOpens(doorId, { allowedDoorIds });
        pendingOpens = claimed.opens || [];
      } catch (claimErr) {
        if (claimErr.status === 403) pendingOpensError = 'puerta_no_vinculada';
        console.warn('[lectores/heartbeat] claimPendingLocalOpens', claimErr.message);
      }
    }

    res.json({
      ok: true,
      lectorId: lector.id,
      ultimaConexion: lector.ultimaConexion,
      connectionStatus: resolveConnectionStatus(lector.ultimaConexion),
      forceResync: Boolean(lector.forceResync),
      // Flags de Admin: la estación puede adoptarlos sin re-descargar el JSON.
      offlineCache: Boolean(lector.offlineCache),
      localFirstMode: Boolean(lector.localFirstMode),
      offlineCacheRefreshMs: lector.offlineCacheRefreshMs ?? null,
      offlineCacheMaxAgeHours: lector.offlineCacheMaxAgeHours ?? null,
      puertoDetectado: lector.puertoDetectado || null,
      inputModeDetectado: lector.inputModeDetectado || null,
      pendingOpens,
      ...(pendingOpensError ? { pendingOpensError } : {})
    });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || 'Error en heartbeat',
      code: err.code
    });
  }
});

/**
 * Poll rápido del bridge (~2 s): aperturas en cola + forceResync de allowlist.
 * Mismo auth kiosk que heartbeat.
 */
router.post('/api/lectores/claim-pending-opens', auth, async (req, res) => {
  try {
    const username = resolveAuthUsername(req.user);
    if (!username) {
      return res.status(401).json({ message: 'No autenticado' });
    }
    const doorId = String(req.body?.doorId || '').trim();
    if (!doorId) {
      return res.status(400).json({ message: 'doorId requerido' });
    }
    // La estación solo reclama aperturas de SUS puertas: si no, 403 y la cola no se toca.
    const allowedDoorIds = await listDoorIdsForKioskUser(username);
    const { claimPendingLocalOpens } = require('../lib/pendingLocalOpens');
    const claimed = await claimPendingLocalOpens(doorId, { allowedDoorIds });

    let forceResync = false;
    let offlineCache = false;
    let localFirstMode = false;
    let offlineCacheRefreshMs = null;
    let offlineCacheMaxAgeHours = null;
    try {
      const claimedResync = await claimForceResync({
        username,
        lectorId: req.body?.lectorId || null,
        doorId,
        readerId: req.body?.readerId || null
      });
      forceResync = Boolean(claimedResync.forceResync);
      offlineCache = Boolean(claimedResync.offlineCache);
      localFirstMode = Boolean(claimedResync.localFirstMode);
      offlineCacheRefreshMs = claimedResync.offlineCacheRefreshMs;
      offlineCacheMaxAgeHours = claimedResync.offlineCacheMaxAgeHours;
    } catch (resyncErr) {
      // Si no hay lector vinculado, igual devolvemos opens.
      if (resyncErr.status !== 404) {
        console.warn('[lectores/claim-pending-opens] claimForceResync', resyncErr.message);
      }
    }

    res.json({
      ok: true,
      doorId,
      opens: claimed.opens || [],
      forceResync,
      offlineCache,
      localFirstMode,
      offlineCacheRefreshMs,
      offlineCacheMaxAgeHours
    });
  } catch (err) {
    res.status(err.status || 500).json({
      message: err.message || 'Error al reclamar aperturas',
      code: err.code
    });
  }
});

module.exports = router;
