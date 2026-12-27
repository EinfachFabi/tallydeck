import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, KeyRound, LoaderCircle } from 'lucide-react';
import type { CinemaConfig } from '../types';
import { api } from '../api';
import { useI18n } from '../i18n/I18nContext';
import { cn, errorText } from '../utils/format';

export function ApiSettings() {
  const { t } = useI18n();
  const [config, setConfig] = useState<CinemaConfig | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  useEffect(() => {
    api
      .getCinemaConfig()
      .then(setConfig)
      .catch((err) => setMessage({ text: errorText(err, t), isError: true }));
  }, [t]);

  async function run(action: () => Promise<CinemaConfig>, success: string) {
    setBusy(true);
    setMessage(null);
    try {
      setConfig(await action());
      setKey('');
      setMessage({ text: success, isError: false });
    } catch (err) {
      setMessage({ text: errorText(err, t), isError: true });
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (key.trim()) void run(() => api.setTmdbKey(key), t('settings.api.saved'));
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold">{t('settings.api.title')}</h3>
        <p className="mt-0.5 text-xs text-muted">{t('settings.api.hint')}</p>
      </div>

      <div className="space-y-3 rounded-xl border border-line bg-canvas/60 p-4">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          <KeyRound className="h-4 w-4 text-accent" />
          <label htmlFor="settings-tmdb-key">{t('settings.api.keyLabel')}</label>
          {config?.keyRejected && (
            <span className="inline-flex items-center gap-1 rounded-md bg-warning/15 px-2 py-0.5 text-xs text-warning">
              <AlertTriangle className="h-3.5 w-3.5" />
              {t('settings.api.keyRejected')}
            </span>
          )}
          {config?.tmdbKey && !config.keyRejected && (
            <span className="inline-flex items-center gap-1 rounded-md bg-success/15 px-2 py-0.5 text-xs text-success">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {t('settings.api.keySet')}
            </span>
          )}
        </div>

        <p className="text-xs text-muted">{t('settings.api.tmdbHint')}</p>

        {config?.tmdbKey === 'env' ? (
          <p className="text-xs text-muted">{t('settings.api.managedByServer')}</p>
        ) : (
          <>
            <form onSubmit={submit} className="flex flex-wrap gap-2">
              <input
                id="settings-tmdb-key"
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={t(config?.tmdbKey ? 'settings.api.replacePlaceholder' : 'settings.api.placeholder')}
                className="h-10 min-w-48 flex-1 rounded-lg border border-line bg-surface px-3 text-sm focus:border-accent focus:outline-none"
              />
              <button
                type="submit"
                disabled={busy || !key.trim()}
                className="flex h-10 items-center gap-2 rounded-lg bg-accent px-4 text-sm font-semibold text-canvas hover:opacity-90 disabled:opacity-50"
              >
                {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
                {t('settings.api.save')}
              </button>
              {config?.tmdbKey === 'settings' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(api.removeTmdbKey, t('settings.api.removed'))}
                  className="h-10 rounded-lg border border-line px-4 text-sm font-medium text-muted hover:border-danger hover:text-danger disabled:opacity-50"
                >
                  {t('common.remove')}
                </button>
              )}
            </form>
            <a
              href="https://www.themoviedb.org/settings/api"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
            >
              {t('settings.api.getKey')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </>
        )}
        {message && (
          <p role="status" className={cn('text-sm', message.isError ? 'text-danger' : 'text-success')}>
            {message.text}
          </p>
        )}
      </div>
      <p className="text-xs text-muted">{t('settings.api.privacy')}</p>
    </div>
  );
}
