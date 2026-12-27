import type { TFunction } from '../../i18n/I18nContext';

/** Countries offered in the region filter; names come from Intl in the UI language. */
const REGION_CODES = [
  'AR', 'AT', 'AU', 'BE', 'BR', 'CA', 'CH', 'CN', 'CZ', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'GR', 'HU', 'IE', 'IN',
  'IT', 'JP', 'KR', 'MX', 'NL', 'NO', 'NZ', 'PL', 'PT', 'RO', 'SE', 'TR', 'TW', 'UA', 'US', 'ZA',
];

export function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames(locale, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function listRegions(locale: string): { code: string; name: string }[] {
  return REGION_CODES.map((code) => ({ code, name: countryName(code, locale) })).sort((a, b) =>
    a.name.localeCompare(b.name, locale),
  );
}

/** Formats a YYYY-MM-DD release day without shifting it into the local time zone. */
export function formatReleaseDate(
  day: string,
  locale: string,
  options: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', year: 'numeric' },
): string {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

export function genreLabel(genre: string, t: TFunction): string {
  const key = `cinema.genres.${genre}`;
  const label = t(key);
  return label === key ? genre : label;
}
