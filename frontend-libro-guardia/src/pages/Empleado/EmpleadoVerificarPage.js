import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Moon, Sun, XCircle } from 'lucide-react';
import { apiFetch } from '../../services/api';
import brand from '../../config/brand';
import { useTheme } from '../../hooks/useTheme';

/**
 * Link del mail de confirmación del autorregistro (sin login).
 * Confirmar exige elegir la contraseña acá: la del registro no queda vigente.
 */
function EmpleadoVerificarPage() {
  const { token } = useParams();
  const { toggleTheme, isDark } = useTheme();
  const [state, setState] = useState({ status: 'form', message: '' });
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError('');
    if (password !== repeat) {
      setFormError('Las dos contraseñas no coinciden.');
      return;
    }
    setState({ status: 'loading', message: '' });
    try {
      await apiFetch('/public/empleado/verificar', {
        method: 'POST',
        token: null,
        skipSessionExpiry: true,
        body: { token, password }
      });
      setState({ status: 'ok', message: '' });
    } catch (err) {
      if (err.status === 400 && err.data?.code === 'clave_invalida') {
        setFormError(err.message || 'Elegí otra contraseña.');
        setState({ status: 'form', message: '' });
      } else if (err.status === 400 || err.status === 410) {
        setState({ status: 'invalid', message: '' });
      } else {
        setState({ status: 'error', message: err.message || 'No se pudo confirmar el mail. Probá de nuevo en un rato.' });
      }
    }
  };

  return (
    <div className="auth-page empleado-auth-page">
      <button
        type="button"
        className="theme-toggle-btn auth-theme-toggle"
        onClick={toggleTheme}
        aria-label={isDark ? 'Activar modo claro' : 'Activar modo oscuro'}
      >
        {isDark ? <Sun size={18} /> : <Moon size={18} />}
      </button>

      <div className="auth-card auth-card-modern empleado-card">
        <div className="auth-brand">
          <img src={brand.logoPath} alt={brand.logoAlt} className="auth-logo" />
          <div>
            <h1 className="auth-title">Confirmar mail</h1>
          </div>
        </div>

        {(state.status === 'form' || state.status === 'loading') && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <p className="auth-help-text">
              Elegí la contraseña con la que vas a entrar. Puede ser la misma que pusiste al registrarte.
            </p>
            {formError && (
              <div className="error-message auth-inline-message" role="alert">
                <AlertCircle size={20} />
                <span>{formError}</span>
              </div>
            )}
            <div>
              <label htmlFor="verifPassword" className="field-label">Contraseña</label>
              <div className="password-field-wrap">
                <input
                  id="verifPassword"
                  type={showPassword ? 'text' : 'password'}
                  className="input-field"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
              <p className="text-xs text-gray-500 mt-1">Mínimo 8 caracteres; no puede ser igual al email.</p>
            </div>
            <div>
              <label htmlFor="verifRepeat" className="field-label">Repetí la contraseña</label>
              <input
                id="verifRepeat"
                type={showPassword ? 'text' : 'password'}
                className="input-field"
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
                autoComplete="new-password"
                minLength={8}
                required
              />
            </div>
            <button type="submit" className="btn btn-primary w-full" disabled={state.status === 'loading'}>
              {state.status === 'loading' ? 'Confirmando…' : 'Confirmar mail'}
            </button>
          </form>
        )}

        {state.status === 'ok' && (
          <div role="status">
            <h2 className="auth-subtitle"><CheckCircle2 size={20} /> ¡Listo! Tu mail quedó confirmado</h2>
            <p className="auth-help-text">Ya podés iniciar sesión con la contraseña que elegiste.</p>
            <Link to="/empleado/login" className="btn btn-primary w-full">Iniciar sesión</Link>
          </div>
        )}

        {state.status === 'invalid' && (
          <div role="alert">
            <h2 className="auth-subtitle"><XCircle size={20} /> El link venció o ya se usó</h2>
            <p className="auth-help-text">
              Iniciá sesión con tu mail y la contraseña que pusiste al registrarte: si el link venció, te mandamos uno nuevo.
              Si ya lo confirmaste antes, no tenés que hacer nada más.
            </p>
            <Link to="/empleado/login" className="btn btn-secondary w-full">Iniciar sesión</Link>
          </div>
        )}

        {state.status === 'error' && (
          <div role="alert">
            <p className="auth-help-text">{state.message}</p>
            <Link to="/empleado/login" className="btn btn-secondary w-full">Iniciar sesión</Link>
          </div>
        )}
      </div>
    </div>
  );
}

export default EmpleadoVerificarPage;
