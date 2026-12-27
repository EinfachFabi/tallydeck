import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, UNAUTHORIZED_EVENT } from '../api';
import { LoginPage } from '../pages/LoginPage';

interface AuthContextValue {
  /** True when the server requires a password (AUTH_PASSWORD is set). */
  enabled: boolean;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

type AuthState = 'checking' | 'open' | 'signedIn' | 'signedOut';

/** Renders the app only when no login is required or a valid session exists; otherwise the login page. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>('checking');

  useEffect(() => {
    let cancelled = false;
    api
      .authStatus()
      .then((s) => {
        if (!cancelled) setState(!s.enabled ? 'open' : s.authenticated ? 'signedIn' : 'signedOut');
      })
      // Server unreachable: show the app with its regular error handling; a later 401 opens the login.
      .catch(() => {
        if (!cancelled) setState('open');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Any 401 response (expired session, changed password) leads back to the login page.
  useEffect(() => {
    const onUnauthorized = () => setState('signedOut');
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  // Only leaves the app once the server has really ended the session.
  const logout = useCallback(async () => {
    await api.logout();
    setState('signedOut');
  }, []);

  const value = useMemo(() => ({ enabled: state === 'signedIn', logout }), [state, logout]);

  if (state === 'checking') {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-accent" />
      </div>
    );
  }
  if (state === 'signedOut') return <LoginPage onSuccess={() => setState('signedIn')} />;
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
