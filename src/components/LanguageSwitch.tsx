import { Languages } from 'lucide-react';
import { LANGUAGES, useI18n } from '../i18n/I18nContext';
import { cn } from '../utils/format';

export function LanguageSwitch() {
  const { t, language, setLanguage } = useI18n();
  return (
    <div className="flex items-center gap-2.5" role="group" aria-label={t('topbar.language')}>
      <Languages className="h-5 w-5 text-muted" aria-hidden="true" />
      <div className="flex rounded-lg border border-line bg-surface p-1">
        {LANGUAGES.map((lang) => (
          <button
            key={lang.code}
            type="button"
            title={lang.name}
            onClick={() => setLanguage(lang.code)}
            aria-pressed={language === lang.code}
            className={cn(
              'rounded-md px-3 py-1 text-xs font-semibold transition-colors',
              language === lang.code ? 'bg-accent text-canvas' : 'text-muted hover:text-fg',
            )}
          >
            {lang.label}
          </button>
        ))}
      </div>
    </div>
  );
}
