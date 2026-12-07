import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { apiFetch } from '../services/api';
import { checkBackendConnectivity } from '../utils/connectivity';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';
import * as offlineQueue from '../utils/offlineQueue';

const OfflineQueueContext = createContext(null);

export function OfflineQueueProvider({ children }) {
  const { authToken, currentUser } = useAuth();
  const { showSuccess, showError } = useToast();
  const [pendingCount, setPendingCount] = useState(0);
  const [rejectedItems, setRejectedItems] = useState([]);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const flushingRef = useRef(false);
  const userId = currentUser?.id ? String(currentUser.id) : '';

  const refreshCount = useCallback(async () => {
    try {
      const [n, rejected] = await Promise.all([
        offlineQueue.count(userId),
        offlineQueue.listRejected()
      ]);
      setPendingCount(n);
      setRejectedItems(rejected.map((item) => ({
        ...item,
        ownedByCurrentUser: Boolean(userId) && item.ownerId === userId
      })));
    } catch (err) {
      console.error('Error al contar cola offline:', err);
    }
  }, [userId]);

  const enqueueEntry = useCallback(async (type, data) => {
    await offlineQueue.enqueue({
      type: 'entry',
      payload: { type, ...data },
      ownerId: userId,
      createdAt: Date.now()
    });
    await refreshCount();
  }, [refreshCount, userId]);

  const probeConnectivity = useCallback(async () => {
    const result = await checkBackendConnectivity({
      timeoutMs: 2500,
      token: authToken || undefined
    });
    setIsOnline(result.online);
    return result.online;
  }, [authToken]);

  const flushQueue = useCallback(async () => {
    if (!authToken || !userId || flushingRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsOnline(false);
      return;
    }

    flushingRef.current = true;
    try {
      // Solo lo que cargó este usuario: se manda con su sesión y a su nombre.
      const pending = await offlineQueue.listPendingFor(userId);
      if (!pending.length) {
        await refreshCount();
        return;
      }

      const reallyOnline = await probeConnectivity();
      if (!reallyOnline) return;

      let sent = 0;
      for (const item of pending) {
        try {
          if (item.type === 'entry' && item.payload) {
            await apiFetch('/entries', {
              method: 'POST',
              token: authToken,
              body: { ...item.payload, offlineQueuedBy: item.ownerId }
            });
          }
          await offlineQueue.remove(item.id);
          sent += 1;
        } catch (err) {
          if (err.isNetworkError || err.status === 0) {
            setIsOnline(false);
            break;
          }
          if (err.isSessionExpired) {
            break;
          }
          // El servidor rechazó este registro. Se conserva, marcado, y se sigue con el resto.
          console.error('Error al reenviar ítem offline:', err);
          try {
            await offlineQueue.markRejected(
              item.id,
              err.message || 'El servidor no aceptó el registro'
            );
          } catch (markErr) {
            console.error('No se pudo marcar el ítem como rechazado:', markErr);
          }
        }
      }

      await refreshCount();
      if (sent > 0) {
        showSuccess(
          sent === 1
            ? 'Se envió 1 registro pendiente guardado sin conexión.'
            : `Se enviaron ${sent} registros pendientes guardados sin conexión.`
        );
      }
    } catch (err) {
      console.error('Error al vaciar cola offline:', err);
      if (!err.isSessionExpired) {
        showError(err.message || 'No se pudieron enviar los registros pendientes.');
      }
    } finally {
      flushingRef.current = false;
    }
  }, [authToken, userId, probeConnectivity, refreshCount, showError, showSuccess]);

  const retryRejected = useCallback(async (id) => {
    const updated = await offlineQueue.markPending(id, userId);
    await refreshCount();
    if (!updated) {
      showError('Este registro lo cargó otro usuario. Solo esa persona lo puede reintentar desde su sesión.');
      return;
    }
    await flushQueue();
  }, [flushQueue, refreshCount, showError, userId]);

  const discardRejected = useCallback(async (id) => {
    await offlineQueue.remove(id);
    await refreshCount();
  }, [refreshCount]);

  useEffect(() => {
    refreshCount();
  }, [refreshCount]);

  useEffect(() => {
    const onOnline = () => {
      // No confiar solo en el evento del navegador: validar contra el backend.
      probeConnectivity().then((ok) => {
        if (ok) flushQueue();
      });
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [flushQueue, probeConnectivity]);

  // Al recuperar sesión, mandar lo pendiente de ese usuario (flushQueue no sale a la red si no hay nada).
  useEffect(() => {
    if (!authToken || !userId) return undefined;
    const t = setTimeout(() => { flushQueue(); }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al entrar en sesión
  }, [authToken, userId]);

  const value = useMemo(() => ({
    pendingCount,
    rejectedItems,
    isOnline,
    enqueueEntry,
    flushQueue,
    refreshCount,
    probeConnectivity,
    retryRejected,
    discardRejected
  }), [
    pendingCount,
    rejectedItems,
    isOnline,
    enqueueEntry,
    flushQueue,
    refreshCount,
    probeConnectivity,
    retryRejected,
    discardRejected
  ]);

  return (
    <OfflineQueueContext.Provider value={value}>
      {children}
    </OfflineQueueContext.Provider>
  );
}

export function useOfflineQueue() {
  const ctx = useContext(OfflineQueueContext);
  if (!ctx) {
    throw new Error('useOfflineQueue debe usarse dentro de OfflineQueueProvider');
  }
  return ctx;
}

export default OfflineQueueContext;
