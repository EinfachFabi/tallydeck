import type { DatabaseSync } from '../db.ts';
import { getSettingValue, setSettingValue } from './shared.ts';

// ---------- Optional Login (password verifier + sessions) ----------

const VERIFIER_KEY = 'authVerifier';

export interface AuthVerifier {
  salt: string;
  hash: string;
}

export function getAuthVerifier(db: DatabaseSync): AuthVerifier | null {
  const [salt, hash] = (getSettingValue(db, VERIFIER_KEY) ?? '').split(':');
  return salt && hash ? { salt, hash } : null;
}

export function saveAuthVerifier(db: DatabaseSync, verifier: AuthVerifier): void {
  setSettingValue(db, VERIFIER_KEY, `${verifier.salt}:${verifier.hash}`);
}

/** Removes the stored verifier and every session (password changed or login disabled). */
export function clearAuthState(db: DatabaseSync): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(VERIFIER_KEY);
  db.prepare('DELETE FROM sessions').run();
}

export function insertSession(db: DatabaseSync, id: string, expiresAt: number, now = Date.now()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)').run(id, now, expiresAt);
}

export function isSessionValid(db: DatabaseSync, id: string, now = Date.now()): boolean {
  return db.prepare('SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?').get(id, now) !== undefined;
}

export function deleteSession(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
}
