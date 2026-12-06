/**
 * Small, dependency-free time zone helpers built on Intl.
 * All "zoned" calculations treat a calendar day as it is experienced
 * in the chosen IANA time zone (e.g. "Europe/Berlin"), including DST.
 */

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** All IANA zones the browser knows (falls back to a short curated list on old engines). */
export function listTimeZones(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  const zones = intl.supportedValuesOf?.('timeZone') ?? [
    'Europe/Berlin',
    'Europe/Vienna',
    'Europe/Zurich',
    'Europe/London',
    'America/New_York',
    'America/Los_Angeles',
    'Asia/Tokyo',
  ];
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = partsFormatterCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsFormatterCache.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function zonedParts(ts: number, tz: string): ZonedParts {
  const out: Record<string, number> = {};
  for (const p of partsFormatter(tz).formatToParts(ts)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

/** Offset of the zone from UTC at the given instant, in ms. */
export function zoneOffsetMs(ts: number, tz: string): number {
  const p = zonedParts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** Instant of local midnight for the given calendar date in the zone (month 1-12, day may overflow). */
export function zonedMidnight(year: number, month: number, day: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day);
  let ts = guess - zoneOffsetMs(guess, tz);
  // Second pass corrects for a DST switch between guess and result.
  ts = guess - zoneOffsetMs(ts, tz);
  return ts;
}

/** "YYYY-MM-DD" of the instant as seen in the zone. */
export function zonedDayKey(ts: number, tz: string): string {
  const p = zonedParts(ts, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * The 7 local midnights of the (Monday-based) week containing `ts`, shifted by `weekOffset`,
 * plus the end instant (next Monday 00:00).
 */
export function zonedWeek(ts: number, tz: string, weekOffset = 0): { days: number[]; end: number } {
  const p = zonedParts(ts, tz);
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 = Sunday
  const mondayDay = p.day - ((weekday + 6) % 7) + weekOffset * 7;
  const days = Array.from({ length: 7 }, (_, i) => zonedMidnight(p.year, p.month, mondayDay + i, tz));
  return { days, end: zonedMidnight(p.year, p.month, mondayDay + 7, tz) };
}

/** Human-readable UTC offset like "UTC+1" or "UTC+5:30". */
export function formatUtcOffset(ts: number, tz: string): string {
  const minutes = Math.round(zoneOffsetMs(ts, tz) / 60_000);
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

/** German-speaking zones that use their own regional locale. */
const GERMAN_REGION_BY_ZONE: Record<string, string> = {
  'Europe/Vienna': 'de-AT',
  'Europe/Zurich': 'de-CH',
  'Europe/Vaduz': 'de-LI',
  'Europe/Luxembourg': 'de-LU',
};

const ENGLISH_REGION_BY_PREFIX: [string, string][] = [
  ['America/', 'en-US'],
  ['US/', 'en-US'],
  ['Pacific/Honolulu', 'en-US'],
  ['Australia/', 'en-AU'],
  ['Pacific/Auckland', 'en-NZ'],
  ['Asia/Kolkata', 'en-IN'],
  ['Asia/Calcutta', 'en-IN'],
  ['Asia/Singapore', 'en-SG'],
  ['Europe/Dublin', 'en-IE'],
  ['Africa/Johannesburg', 'en-ZA'],
];

/**
 * Locale used for dates and times, derived from the anime language + the
 * user's time zone, e.g. DE + Europe/Berlin -> "de-DE" (24h, 06.12.2026),
 * EN + America/New_York -> "en-US" (12h, 12/06/2026), EN + Europe/* -> "en-GB".
 */
export function dateLocaleFor(language: 'ja' | 'de' | 'en', tz: string): string {
  if (language === 'ja') return 'ja-JP';
  if (language === 'de') return GERMAN_REGION_BY_ZONE[tz] ?? 'de-DE';
  if (tz === 'America/Toronto' || tz === 'America/Vancouver') return 'en-CA';
  for (const [prefix, loc] of ENGLISH_REGION_BY_PREFIX) {
    if (tz.startsWith(prefix)) return loc;
  }
  return 'en-GB';
}
