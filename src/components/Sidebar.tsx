import { NavLink } from 'react-router-dom';
import { PanelLeftClose, PanelLeftOpen, Settings } from 'lucide-react';
import type { VersionInfo } from '../types';
import { NAV_ITEMS } from '../navigation';
import { useI18n } from '../i18n/I18nContext';
import { cn } from '../utils/format';

interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  onOpenSettings: () => void;
  versionInfo: VersionInfo | null;
}

/** Tooltip shown next to icons while the sidebar is collapsed. */
function Tooltip({ label, show }: { label: string; show: boolean }) {
  if (!show) return null;
  return (
    <span className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-md border border-line bg-elevated px-2.5 py-1 text-xs font-medium text-fg opacity-0 shadow-lg transition-opacity group-hover:opacity-100">
      {label}
    </span>
  );
}

export function Sidebar({ collapsed, onToggle, onOpenSettings, versionInfo }: SidebarProps) {
  const { t } = useI18n();
  const currentVersion = versionInfo?.current ?? __APP_VERSION__;
  const updateAvailable = Boolean(versionInfo?.updateAvailable && versionInfo.latest);
  const packageHref = versionInfo?.packageUrl ?? versionInfo?.packagesUrl;

  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col border-r border-line bg-sidebar transition-[width] duration-200 ease-out',
        collapsed ? 'w-18' : 'w-60',
      )}
    >
      {/* Brand + collapse/expand toggle (logo stays locked on the 36px center axis in both states) */}
      <div className="flex h-16 items-center border-b border-line pl-4 pr-3">
        {collapsed ? (
          <button
            type="button"
            onClick={onToggle}
            aria-label={t('nav.expand')}
            className="group relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-elevated hover:text-fg"
          >
            <img
              src="/favicon.svg"
              alt=""
              className="h-9 w-9 shrink-0 transition-all duration-150 group-hover:scale-90 group-hover:opacity-0 group-focus-visible:scale-90 group-focus-visible:opacity-0"
            />
            <PanelLeftOpen className="absolute h-5.5 w-5.5 scale-90 opacity-0 transition-all duration-150 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:scale-100 group-focus-visible:opacity-100" />
            <Tooltip label={t('nav.expand')} show={true} />
          </button>
        ) : (
          <div className="flex h-10 w-10 shrink-0 items-center justify-center">
            <img src="/favicon.svg" alt="" className="h-9 w-9 shrink-0" />
          </div>
        )}

        <div
          aria-hidden={collapsed}
          className={cn(
            'min-w-0 overflow-hidden transition-all duration-200 ease-out',
            collapsed ? 'pointer-events-none ml-0 max-w-0 opacity-0' : 'ml-2 flex-1 max-w-40 opacity-100',
          )}
        >
          <div className="truncate text-base font-semibold tracking-tight">{t('app.name')}</div>
          <div className="flex items-center gap-1.5 truncate text-[10.5px] leading-tight text-muted">
            <span className="shrink-0 tabular-nums">v{currentVersion}</span>
            {updateAvailable && versionInfo?.latest && packageHref && (
              <a
                href={packageHref}
                target="_blank"
                rel="noopener noreferrer"
                tabIndex={collapsed ? -1 : 0}
                title={t('update.availableTooltip', { version: `v${versionInfo.latest}` })}
                className="inline-flex min-w-0 items-center gap-1 font-medium text-success transition-opacity hover:underline"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
                <span className="truncate">{t('update.badge', { version: `v${versionInfo.latest}` })}</span>
              </a>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={onToggle}
          tabIndex={collapsed ? -1 : 0}
          aria-hidden={collapsed}
          aria-label={t('nav.collapse')}
          className={cn(
            'shrink-0 overflow-hidden rounded-lg text-muted transition-all duration-150 hover:bg-elevated hover:text-fg',
            collapsed ? 'pointer-events-none ml-0 w-0 p-0 opacity-0' : 'ml-1 p-1.5 opacity-100',
          )}
        >
          <PanelLeftClose className="h-5.5 w-5.5" />
        </button>
      </div>

      {/* Navigation (fixed px-3.5 keeps every 24px icon centered at x=36px without jumping on collapse) */}
      <nav className="flex-1 space-y-1.5 p-2.5">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const label = t(item.labelKey);
          return (
            <NavLink
              key={item.id}
              to={item.path}
              aria-label={label}
              className={({ isActive }) =>
                cn(
                  'group relative flex items-center rounded-xl px-3.5 py-3 text-sm font-medium transition-colors',
                  isActive ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-elevated hover:text-fg',
                )
              }
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                <Icon className="h-6 w-6" />
              </span>
              <span
                className={cn(
                  'overflow-hidden whitespace-nowrap transition-all duration-200 ease-out',
                  collapsed ? 'ml-0 max-w-0 opacity-0' : 'ml-3 max-w-44 opacity-100',
                )}
              >
                {label}
              </span>
              <Tooltip label={label} show={collapsed} />
            </NavLink>
          );
        })}
      </nav>

      {/* Settings button at the bottom of the left sidebar */}
      <div className="border-t border-line p-2.5">
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={t('nav.settings')}
          className="group relative flex w-full items-center rounded-xl px-3.5 py-3 text-sm font-medium text-muted transition-colors hover:bg-elevated hover:text-fg"
        >
          <span className="relative flex h-6 w-6 shrink-0 items-center justify-center">
            <Settings className="h-5.5 w-5.5" />
            {collapsed && updateAvailable && (
              <span
                className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-success ring-2 ring-sidebar"
                aria-hidden="true"
              />
            )}
          </span>
          <span
            className={cn(
              'flex items-center overflow-hidden whitespace-nowrap transition-all duration-200 ease-out',
              collapsed ? 'ml-0 max-w-0 opacity-0' : 'ml-3 max-w-44 flex-1 opacity-100',
            )}
          >
            <span className="flex-1 truncate text-left">{t('nav.settings')}</span>
            {updateAvailable && (
              <span className="ml-2 h-2 w-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
            )}
          </span>
          <Tooltip label={t('nav.settings')} show={collapsed} />
        </button>
      </div>
    </aside>
  );
}
