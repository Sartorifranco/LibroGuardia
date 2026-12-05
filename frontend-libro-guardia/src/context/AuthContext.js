import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState
} from 'react';
import {
  apiFetch,
  COOKIE_SESSION,
  resetSessionExpiryFlag,
  setSessionExpiredHandler
} from '../services/api';
import { useToast } from './ToastContext';
import { hasPermission } from '../utils/permissions';

// Mismos permisos que exige GET /api/admin/roles.
const ROLES_VIEW_PERMISSIONS = ['roles.view', 'roles.manage', 'settings.permissions'];

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const { showError } = useToast();
  const [authToken, setAuthToken] = useState(() => localStorage.getItem('authToken') || null);
  const [currentUser, setCurrentUser] = useState(null);
  const [systemRoles, setSystemRoles] = useState([]);
  const [authLoading, setAuthLoading] = useState(true);

  const logout = useCallback(() => {
    setAuthToken(null);
    let stored = null;
    try {
      stored = localStorage.getItem('authToken');
      localStorage.removeItem('authToken');
    } catch {
      // ignore
    }
    if (stored === COOKIE_SESSION) {
      apiFetch('/auth/logout', { method: 'POST', token: null, skipSessionExpiry: true }).catch(() => {});
    }
    setCurrentUser(null);
    setSystemRoles([]);
  }, []);

  useEffect(() => {
    setSessionExpiredHandler((message) => {
      logout();
      if (message) showError(message);
    });
    return () => setSessionExpiredHandler(null);
  }, [logout, showError]);

  const login = useCallback(async (username, password) => {
    const data = await apiFetch('/auth/login', {
      method: 'POST',
      token: null,
      skipSessionExpiry: true,
      body: {
        username: String(username || '').trim().toLowerCase(),
        password
      }
    });
    resetSessionExpiryFlag();
    const token = data.token || (data.cookieSession ? COOKIE_SESSION : null);
    setAuthToken(token);
    localStorage.setItem('authToken', token);
    setCurrentUser(data.user);
    return data.user;
  }, []);

  const refreshCurrentUser = useCallback(async () => {
    if (!authToken) return null;
    const data = await apiFetch('/auth/me', { token: authToken });
    setCurrentUser(data.user);
    return data.user;
  }, [authToken]);

  const changePassword = useCallback(async (currentPassword, newPassword) => {
    if (!authToken) {
      throw new Error('No hay sesión activa');
    }
    await apiFetch('/auth/change-password', {
      method: 'POST',
      token: authToken,
      body: { currentPassword, newPassword }
    });
    const user = await refreshCurrentUser();
    return user;
  }, [authToken, refreshCurrentUser]);

  useEffect(() => {
    let cancelled = false;

    const fetchCurrentUser = async () => {
      if (!authToken) {
        if (!cancelled) {
          setCurrentUser(null);
          setAuthLoading(false);
        }
        return;
      }

      try {
        if (!cancelled) setAuthLoading(true);
        const data = await apiFetch('/auth/me', { token: authToken });
        if (cancelled) return;
        setCurrentUser(data.user);
      } catch (err) {
        console.error('Error al obtener usuario actual:', err);
        // 401: apiFetch ya disparó session-expired / logout.
        // 403 no cierra sesión (falta de permiso, no token vencido).
        // Errores de red o HTML cacheado de Hosting NO deben tumbar una sesión
        // recién creada por /auth/login (el user ya viene en esa respuesta).
        if (!cancelled && !err.isSessionExpired) {
          const keepSession = Boolean(
            err.isForbidden
            || err.status === 403
            || err.isNetworkError
            || err.isHtmlInsteadOfApi
            || err.status === 0
            || err.status === 502
          );
          if (!keepSession) {
            logout();
          } else if (err.isForbidden || err.status === 403) {
            showError(err.message || 'No tenés permiso para hacer esto.');
          }
        }
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    };

    fetchCurrentUser();
    return () => {
      cancelled = true;
    };
  }, [authToken, logout, showError]);

  useEffect(() => {
    // Sin permiso de ver roles no se pide la lista (evita un 403 en cada carga).
    const canViewRoles = ROLES_VIEW_PERMISSIONS.some((perm) => hasPermission(currentUser, perm));
    if (!authToken || !currentUser || !canViewRoles) {
      setSystemRoles([]);
      return undefined;
    }

    let cancelled = false;
    const loadRoles = async () => {
      try {
        const data = await apiFetch('/admin/roles', {
          token: authToken,
          allowForbidden: true
        });
        if (!cancelled) setSystemRoles(data.roles || []);
      } catch {
        if (!cancelled) setSystemRoles([]);
      }
    };
    loadRoles();
    return () => {
      cancelled = true;
    };
  }, [authToken, currentUser]);

  const value = useMemo(() => ({
    authToken,
    currentUser,
    setCurrentUser,
    systemRoles,
    setSystemRoles,
    authLoading,
    login,
    logout,
    changePassword,
    refreshCurrentUser,
    isAuthenticated: Boolean(currentUser && authToken)
  }), [
    authToken,
    currentUser,
    systemRoles,
    authLoading,
    login,
    logout,
    changePassword,
    refreshCurrentUser
  ]);

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth debe usarse dentro de AuthProvider');
  }
  return ctx;
}

export default AuthContext;
