import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import EmpleadoVerificarPage from './EmpleadoVerificarPage';

jest.mock('../../services/api', () => ({
  apiFetch: jest.fn()
}));

const { apiFetch } = require('../../services/api');

const TOKEN = 'a'.repeat(64);
const CLAVE = 'placeholder-clave';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/empleado/verificar/${TOKEN}`]}>
      <Routes>
        <Route path="/empleado/verificar/:token" element={<EmpleadoVerificarPage />} />
      </Routes>
    </MemoryRouter>
  );
}

function submitPassword(password = CLAVE, repeat = password) {
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Repetí la contraseña'), { target: { value: repeat } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirmar mail' }));
}

describe('EmpleadoVerificarPage', () => {
  beforeEach(() => apiFetch.mockReset());

  it('no confirma hasta elegir la contraseña', () => {
    renderPage();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('confirma el mail con la contraseña nueva y ofrece ir a iniciar sesión', async () => {
    apiFetch.mockResolvedValue({ message: 'Listo' });
    renderPage();
    submitPassword();
    expect(await screen.findByText(/¡Listo! Tu mail quedó confirmado/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Iniciar sesión' })).toHaveAttribute('href', '/empleado/login');
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch).toHaveBeenCalledWith('/public/empleado/verificar', expect.objectContaining({
      method: 'POST',
      token: null,
      body: { token: TOKEN, password: CLAVE }
    }));
  });

  it('si las contraseñas no coinciden no manda nada', () => {
    renderPage();
    submitPassword(CLAVE, 'otra-cosa-distinta');
    expect(screen.getByText('Las dos contraseñas no coinciden.')).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('si el link venció explica cómo pedir uno nuevo', async () => {
    const err = new Error('El link de confirmación venció.');
    err.status = 410;
    apiFetch.mockRejectedValue(err);
    renderPage();
    submitPassword();
    expect(await screen.findByText(/El link venció o ya se usó/)).toBeInTheDocument();
    expect(screen.getByText(/te mandamos uno nuevo/)).toBeInTheDocument();
  });

  it('si el link ya se usó (400) muestra el mismo aviso', async () => {
    const err = new Error('El link de confirmación no es válido o ya se usó.');
    err.status = 400;
    err.data = { code: 'token_invalido' };
    apiFetch.mockRejectedValue(err);
    renderPage();
    submitPassword();
    expect(await screen.findByText(/El link venció o ya se usó/)).toBeInTheDocument();
  });

  it('si la contraseña no cumple la política queda en el formulario', async () => {
    const err = new Error('La nueva contraseña debe tener al menos 8 caracteres');
    err.status = 400;
    err.data = { code: 'clave_invalida' };
    apiFetch.mockRejectedValue(err);
    renderPage();
    submitPassword();
    expect(await screen.findByText(/al menos 8 caracteres/)).toBeInTheDocument();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
  });
});
