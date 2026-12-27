import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { DatabaseSync } from './db.ts';
import { AppError } from './errors.ts';
import * as repo from './repository.ts';

/**
 * Optional single-password login. Active only when a password is configured (AUTH_PASSWORD).
 *
 * - Sessions live in SQLite (only the token hash is stored), so they survive restarts.
 * - Changing or removing the password invalidates every existing session.
 */

const scryptAsync = promisify(scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'tallydeck_session';
export const SESSION_TTL_MS = 30 * repo.DAY_MS;
const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 5 * 60_000;
const MAX_TRACKED_CLIENTS = 1_000;

export interface AuthServiceOptions {
  password?: string;
  now?: () => number;
}

export interface AuthService {
  readonly enabled: boolean;
  /** Verifies the password and returns a new session token. */
  login: (password: string, client: string) => Promise<string>;
  logout: (cookieHeader: string | undefined) => void;
  /** Returns the session id for a valid session cookie, otherwise null. */
  authenticate: (cookieHeader: string | undefined) => string | null;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function readSessionToken(cookieHeader: string | undefined): string | null {
  for (const part of (cookieHeader ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

export function sessionCookie(token: string | null, secure: boolean): string {
  const maxAge = token ? Math.floor(SESSION_TTL_MS / 1000) : 0;
  return `${SESSION_COOKIE}=${token ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export async function createAuthService(db: DatabaseSync, options: AuthServiceOptions = {}): Promise<AuthService> {
  const now = options.now ?? Date.now;
  const password = options.password;

  if (!password) {
    repo.clearAuthState(db);
    return { enabled: false, login: async () => '', logout: () => {}, authenticate: () => null };
  }

  const stored = repo.getAuthVerifier(db);
  let salt = stored?.salt ?? '';
  let expected = stored ? await scryptAsync(password, salt, 32) : null;
  if (!stored || !expected || expected.toString('hex') !== stored.hash) {
    // First start with a password, or the password changed: drop all old sessions.
    repo.clearAuthState(db);
    salt = randomBytes(16).toString('hex');
    expected = await scryptAsync(password, salt, 32);
    repo.saveAuthVerifier(db, { salt, hash: expected.toString('hex') });
  }
  const expectedHash = expected;

  const attempts = new Map<string, { count: number; resetAt: number }>();

  /** Counts the attempt before verifying it, so parallel guesses cannot slip past the limit. */
  function registerAttempt(client: string): void {
    const ts = now();
    const entry = attempts.get(client);
    if (entry && entry.resetAt > ts) {
      if (entry.count >= MAX_FAILED_ATTEMPTS) {
        throw new AppError('login_rate_limited', 429, 'Too many failed login attempts. Please try again in a few minutes.');
      }
      entry.count += 1;
      return;
    }
    if (attempts.size >= MAX_TRACKED_CLIENTS) {
      for (const [key, value] of attempts) if (value.resetAt <= ts) attempts.delete(key);
      if (attempts.size >= MAX_TRACKED_CLIENTS) attempts.delete(attempts.keys().next().value!);
    }
    attempts.set(client, { count: 1, resetAt: ts + ATTEMPT_WINDOW_MS });
  }

  return {
    enabled: true,
    async login(candidate, client) {
      registerAttempt(client);
      const actual = await scryptAsync(candidate, salt, 32);
      if (!timingSafeEqual(actual, expectedHash)) {
        throw new AppError('invalid_credentials', 401, 'Wrong password.');
      }
      attempts.delete(client);
      const token = randomBytes(32).toString('base64url');
      repo.insertSession(db, hashToken(token), now() + SESSION_TTL_MS, now());
      return token;
    },
    logout(cookieHeader) {
      const token = readSessionToken(cookieHeader);
      if (token) repo.deleteSession(db, hashToken(token));
    },
    authenticate(cookieHeader) {
      const token = readSessionToken(cookieHeader);
      if (!token) return null;
      const id = hashToken(token);
      return repo.isSessionValid(db, id, now()) ? id : null;
    },
  };
}
