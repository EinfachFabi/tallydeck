import { RefreshCw } from 'lucide-react';
import { cn } from '../utils/format';

interface SyncButtonProps {
  label: string;
  /** Shown on hover, e.g. the label plus the time of the last sync. */
  tooltip: string;
  busy: boolean;
  onClick: () => void;
}

/** Compact icon-only refresh button for page toolbars. */
export function SyncButton({ label, tooltip, busy, onClick }: SyncButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={tooltip}
      aria-label={label}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas text-muted transition-colors hover:border-muted/60 hover:text-fg disabled:opacity-50"
    >
      <RefreshCw className={cn('h-4 w-4', busy && 'animate-spin text-accent')} />
    </button>
  );
}
