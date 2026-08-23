import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Login } from './Login';
import { AuthProvider } from '@/components/AuthProvider';
import { useAuthStore } from '@/stores/authStore';

function renderApp(strict = false) {
  const tree = (
    <MemoryRouter initialEntries={['/login']}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe('Login', () => {
  beforeEach(() => {
    useAuthStore.setState({ token: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the login form when unauthenticated', async () => {
    renderApp();
    expect(await screen.findByPlaceholderText('Korisničko ime')).toBeInTheDocument();
  });

  it('redirects an already-authenticated user to the dashboard', async () => {
    useAuthStore.setState({ token: 'existing-token' });
    renderApp();
    expect(await screen.findByText('DASHBOARD')).toBeInTheDocument();
  });

  it("redirects declaratively — no 'update while rendering' warning, even under StrictMode", async () => {
    // Calling navigate() in the render body updates the router while React is rendering
    // Login, which React reports via console.error. <Navigate> does not.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    useAuthStore.setState({ token: 'existing-token' });

    renderApp(true);
    expect(await screen.findByText('DASHBOARD')).toBeInTheDocument();

    const warnings = consoleError.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter((line) =>
        /Cannot update a component .* while rendering a different component/.test(line)
      );
    expect(warnings).toEqual([]);
  });

  it('renders exactly one dashboard route element (no double navigation under StrictMode)', async () => {
    useAuthStore.setState({ token: 'existing-token' });
    renderApp(true);
    expect(await screen.findAllByText('DASHBOARD')).toHaveLength(1);
  });
});
