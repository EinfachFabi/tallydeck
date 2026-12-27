import { useState, type FormEvent } from 'react';
import { AlertTriangle, LogIn } from 'lucide-react';
import { api } from '../api';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { useI18n } from '../i18n/I18nContext';
import { errorText } from '../utils/format';

export function LoginPage({ onSuccess }: { onSuccess: () => void }) {
  const { t } = useI18n();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onSuccess();
    } catch (err) {
      setError(errorText(err, t));
      setPassword('');
      setBusy(false);
    }
  }

  return (
    <main className="flex h-full flex-col items-center justify-center gap-6 overflow-y-auto p-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 shadow-lg">
        <div className="flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="h-10 w-10" />
          <div>
            <h1 className="text-lg font-semibold tracking-tight">{t('app.name')}</h1>
            <p className="text-xs text-muted">{t('auth.hint')}</p>
          </div>
        </div>

        {/* Lets password managers store the entry under a stable name. */}
        <input type="text" name="username" autoComplete="username" value="tallydeck" readOnly hidden />
        <label htmlFor="login-password" className="mt-6 block text-xs font-medium text-muted">
          {t('auth.password')}
        </label>
        <input
          id="login-password"
          type="password"
          name="password"
          autoComplete="current-password"
          autoFocus
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="mt-1.5 h-10 w-full rounded-lg border border-line bg-canvas px-3 text-sm focus:border-accent focus:outline-none"
        />

        {error && (
          <p role="alert" className="mt-3 flex items-center gap-2 text-sm text-danger">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </p>
        )}

        <button
          type="submit"
          disabled={busy || !password}
          className="mt-5 flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-accent text-sm font-semibold text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <LogIn className="h-4 w-4" />
          {t('auth.signIn')}
        </button>
      </form>
      <LanguageSwitch />
    </main>
  );
}
