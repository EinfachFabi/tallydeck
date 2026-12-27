import type { DatabaseSync } from '../db.ts';
import { num, type Row } from './shared.ts';

export type TelemetryService = 'rss' | 'youtube' | 'twitch' | 'anime' | 'cinema' | 'translate' | 'version';

export interface FetchTelemetryRecord {
  service: TelemetryService;
  host: string;
  url: string;
  status: number | null;
  notModified: boolean;
  bytesIn: number;
  durationMs: number;
  error?: string | null;
  createdAt?: number;
}

export interface TelemetryServiceStats {
  service: string;
  requests: number;
  notModified: number;
  errors: number;
  bytesIn: number;
  avgDurationMs: number;
}

export interface TelemetryHostStats {
  host: string;
  requests: number;
  notModified: number;
  errors: number;
  bytesIn: number;
}

export interface TelemetrySummaryDto {
  windowHours: number;
  totalRequests: number;
  notModifiedCount: number;
  notModifiedRate: number;
  errorCount: number;
  totalBytesIn: number;
  avgDurationMs: number;
  byService: TelemetryServiceStats[];
  topHosts: TelemetryHostStats[];
  recentErrors: { service: string; host: string; status: number | null; error: string; createdAt: number }[];
}

const TELEMETRY_MAX_ROWS = 2000;
let telemetryWriteCounter = 0;

export function recordFetchTelemetry(db: DatabaseSync, entry: FetchTelemetryRecord): void {
  try {
    const now = entry.createdAt ?? Date.now();
    db.prepare(
      `INSERT INTO fetch_telemetry (service, host, url, status, not_modified, bytes_in, duration_ms, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.service,
      entry.host.slice(0, 120),
      entry.url.slice(0, 500),
      entry.status,
      entry.notModified ? 1 : 0,
      Math.max(0, Math.round(entry.bytesIn)),
      Math.max(0, Math.round(entry.durationMs)),
      entry.error ? entry.error.slice(0, 300) : null,
      now,
    );
    telemetryWriteCounter += 1;
    if (telemetryWriteCounter % 50 === 0) {
      db.prepare(
        `DELETE FROM fetch_telemetry
          WHERE id NOT IN (SELECT id FROM fetch_telemetry ORDER BY id DESC LIMIT ?)`,
      ).run(TELEMETRY_MAX_ROWS);
    }
  } catch {
    /* telemetry must never disrupt normal sync */
  }
}

export function getTelemetrySummary(db: DatabaseSync, windowHours = 24, now = Date.now()): TelemetrySummaryDto {
  const clampedHours = Math.min(Math.max(Math.round(windowHours) || 24, 1), 168);
  const since = now - clampedHours * 60 * 60 * 1000;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(not_modified), 0) AS not_mod,
              COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errs,
              COALESCE(SUM(bytes_in), 0) AS bytes_in,
              COALESCE(AVG(duration_ms), 0) AS avg_ms
         FROM fetch_telemetry
        WHERE created_at >= ?`,
    )
    .get(since) as Row;

  const serviceRows = db
    .prepare(
      `SELECT service,
              COUNT(*) AS requests,
              COALESCE(SUM(not_modified), 0) AS not_mod,
              COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errs,
              COALESCE(SUM(bytes_in), 0) AS bytes_in,
              COALESCE(AVG(duration_ms), 0) AS avg_ms
         FROM fetch_telemetry
        WHERE created_at >= ?
        GROUP BY service
        ORDER BY requests DESC`,
    )
    .all(since) as Row[];

  const hostRows = db
    .prepare(
      `SELECT host,
              COUNT(*) AS requests,
              COALESCE(SUM(not_modified), 0) AS not_mod,
              COALESCE(SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errs,
              COALESCE(SUM(bytes_in), 0) AS bytes_in
         FROM fetch_telemetry
        WHERE created_at >= ?
        GROUP BY host
        ORDER BY requests DESC
        LIMIT 15`,
    )
    .all(since) as Row[];

  const errorRows = db
    .prepare(
      `SELECT service, host, status, error, created_at
         FROM fetch_telemetry
        WHERE created_at >= ? AND error IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 10`,
    )
    .all(since) as Row[];

  const totalRequests = Number(totals.total ?? 0);
  const notModifiedCount = Number(totals.not_mod ?? 0);

  return {
    windowHours: clampedHours,
    totalRequests,
    notModifiedCount,
    notModifiedRate: totalRequests > 0 ? Math.round((notModifiedCount / totalRequests) * 1000) / 10 : 0,
    errorCount: Number(totals.errs ?? 0),
    totalBytesIn: Number(totals.bytes_in ?? 0),
    avgDurationMs: Math.round(Number(totals.avg_ms ?? 0)),
    byService: serviceRows.map((r) => ({
      service: String(r.service),
      requests: Number(r.requests),
      notModified: Number(r.not_mod),
      errors: Number(r.errs),
      bytesIn: Number(r.bytes_in),
      avgDurationMs: Math.round(Number(r.avg_ms)),
    })),
    topHosts: hostRows.map((r) => ({
      host: String(r.host),
      requests: Number(r.requests),
      notModified: Number(r.not_mod),
      errors: Number(r.errs),
      bytesIn: Number(r.bytes_in),
    })),
    recentErrors: errorRows.map((r) => ({
      service: String(r.service),
      host: String(r.host),
      status: num(r.status),
      error: String(r.error),
      createdAt: Number(r.created_at),
    })),
  };
}
