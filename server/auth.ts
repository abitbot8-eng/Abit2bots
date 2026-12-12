import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, Response } from 'express';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { db, writeAuditLog } from './db.ts';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const configCandidates = [
  path.resolve(process.cwd(), 'firebase-applet-config.json'),
  path.resolve(currentDir, '..', 'firebase-applet-config.json'),
];
const configPath = configCandidates.find((p) => fs.existsSync(p));
let firebaseProjectId = '';
if (configPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { projectId?: string };
    firebaseProjectId = parsed.projectId ?? '';
  } catch {
    firebaseProjectId = '';
  }
}

const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp(firebaseProjectId ? { projectId: firebaseProjectId } : undefined);

const adminAuth = getAuth(adminApp);

function resolveSessionSecret(): string {
  if (process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.trim().length >= 16) {
    return process.env.ADMIN_SESSION_SECRET.trim();
  }
  const secretFile = path.resolve(process.cwd(), 'data', '.session_secret');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf-8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

const SESSION_SECRET = resolveSessionSecret();

const ADMIN_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const USER_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const USER_COOKIE_NAME = 'abit_user_session';
export const ADMIN_COOKIE_NAME = 'abit_admin_session';

export interface AuthenticatedUser {
  uid: string;
  email: string;
  name: string;
  picture?: string;
  provider: string;
  emailVerified: boolean;
}

export interface AuthenticatedRequest extends Request {
  authUser?: AuthenticatedUser;
  adminSession?: {
    adminId: string;
    username: string;
    mustChangePassword: boolean;
  };
}

export function hashPassword(password: string, existingSalt?: string): { hash: string; salt: string } {
  const salt = existingSalt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, storedHash: string, salt: string): boolean {
  const { hash } = hashPassword(password, salt);
  const bufA = Buffer.from(hash, 'hex');
  const bufB = Buffer.from(storedHash, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function initializeAdminFromEnv(): void {
  const envUser = (process.env.ADMIN_USERNAME || 'admin').trim();
  const envPass = process.env.ADMIN_INITIAL_PASSWORD?.trim();

  if (!envPass) {
    return;
  }

  const existing = db
    .prepare('SELECT id, username FROM admin_accounts WHERE username = ?')
    .get(envUser) as { id: string; username: string } | undefined;

  const { hash, salt } = hashPassword(envPass);
  const now = Date.now();

  if (!existing) {
    db.prepare(
      'INSERT INTO admin_accounts (id, username, password_hash, salt, must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
    ).run('admin-primary', envUser, hash, salt, now, now);
    writeAuditLog('SYSTEM', 'boot', 'ADMIN_INIT_ENV', envUser, 'Initialized initial admin from environment variables');
  } else {
    db.prepare(
      'UPDATE admin_accounts SET password_hash = ?, salt = ?, must_change_password = 1, updated_at = ? WHERE id = ?'
    ).run(hash, salt, now, existing.id);
    writeAuditLog('SYSTEM', 'boot', 'ADMIN_SYNC_ENV', envUser, 'Synchronized admin credentials from environment variables');
  }
}

function signHmacToken(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyHmacToken<T extends { exp?: number }>(token: string): T | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as T;
    if (!decoded.exp || decoded.exp < Date.now()) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function signAdminToken(adminId: string, username: string): string {
  return signHmacToken({
    typ: 'admin',
    sub: adminId,
    username,
    iat: Date.now(),
    exp: Date.now() + ADMIN_TOKEN_TTL_MS,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
}

export function verifyAdminToken(token: string): { adminId: string; username: string } | null {
  const decoded = verifyHmacToken<{ typ?: string; sub?: string; username?: string; exp?: number }>(token);
  if (!decoded || decoded.typ !== 'admin' || !decoded.sub || !decoded.username) {
    return null;
  }
  return { adminId: decoded.sub, username: decoded.username };
}

export function signUserToken(uid: string): string {
  return signHmacToken({
    typ: 'user',
    sub: uid,
    iat: Date.now(),
    exp: Date.now() + USER_TOKEN_TTL_MS,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
}

export function verifyUserToken(token: string): AuthenticatedUser | null {
  const decoded = verifyHmacToken<{ typ?: string; sub?: string; exp?: number }>(token);
  if (!decoded || decoded.typ !== 'user' || !decoded.sub) {
    return null;
  }
  const row = db
    .prepare('SELECT uid, email, display_name, photo_url, provider, is_banned FROM users WHERE uid = ?')
    .get(decoded.sub) as
    | {
        uid: string;
        email: string;
        display_name: string;
        photo_url: string | null;
        provider: string;
        is_banned: number;
      }
    | undefined;

  if (!row || row.is_banned === 1) {
    return null;
  }

  return {
    uid: row.uid,
    email: row.email,
    name: row.display_name,
    picture: row.photo_url ?? undefined,
    provider: row.provider,
    emailVerified: true,
  };
}

export async function verifyFirebaseIdToken(idToken: string): Promise<AuthenticatedUser> {
  const decoded = await adminAuth.verifyIdToken(idToken);
  const uid = decoded.uid;
  const identityEmails = decoded.firebase?.identities?.email as string[] | undefined;
  const email = decoded.email || identityEmails?.[0] || `${uid}@firebase.user`;
  const name = (decoded.name as string | undefined) || email.split('@')[0] || 'Guild Operator';
  const picture = decoded.picture;
  const signInProvider = decoded.firebase?.sign_in_provider ?? 'password';
  const provider = signInProvider === 'google.com' ? 'google' : 'password';

  return {
    uid,
    email,
    name,
    picture,
    provider,
    emailVerified: Boolean(decoded.email_verified),
  };
}

export async function verifyAnyUserToken(token: string): Promise<AuthenticatedUser> {
  const clean = (token || '').trim();
  if (!clean || clean === 'null' || clean === 'undefined') {
    throw new Error('Session expired. Please sign in again.');
  }

  const segments = clean.split('.');
  if (segments.length === 2) {
    const localUser = verifyUserToken(clean);
    if (localUser) {
      return localUser;
    }
    throw new Error('Session expired. Please sign in again.');
  }

  if (segments.length === 3) {
    return verifyFirebaseIdToken(clean);
  }

  throw new Error('Invalid session token. Please sign in again.');
}

export function setUserSessionCookie(res: Response, token: string): void {
  const maxAge = Math.floor(USER_TOKEN_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${USER_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`
  );
}

export function clearUserSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${USER_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`
  );
}

export function extractCookieByName(req: Request, targetName: string): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === targetName) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function extractUserCookie(req: Request): string | null {
  return extractCookieByName(req, USER_COOKIE_NAME);
}

export function setAdminSessionCookie(res: Response, token: string): void {
  const maxAge = Math.floor(ADMIN_TOKEN_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`
  );
}

export function clearAdminSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`
  );
}

export function extractAdminCookie(req: Request): string | null {
  return extractCookieByName(req, ADMIN_COOKIE_NAME);
}

function isTrustedCookieCsrf(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return true;
  }
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    return true;
  }
  const origin = req.headers.origin;
  const expectedHost = (req.headers['x-forwarded-host'] || req.headers.host || '') as string;
  if (!origin || !expectedHost) return false;
  try {
    const originHost = new URL(origin).host;
    return originHost === expectedHost.split(',')[0].trim();
  } catch {
    return false;
  }
}

export async function requireFirebaseUser(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  let viaCookie = false;
  try {
    let token: string | null = null;

    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else {
      token = extractUserCookie(req);
      viaCookie = Boolean(token);
    }

    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (viaCookie && !isTrustedCookieCsrf(req)) {
      res.status(403).json({ error: 'Cross-site request validation failed' });
      return;
    }

    const user = await verifyAnyUserToken(token);
    const now = Date.now();

    const existing = db
      .prepare('SELECT uid, is_banned FROM users WHERE uid = ?')
      .get(user.uid) as { uid: string; is_banned: number } | undefined;

    if (existing && existing.is_banned === 1) {
      res.status(403).json({ error: 'Account suspended by guild administrator' });
      return;
    }

    if (!existing) {
      db.prepare(
        'INSERT INTO users (uid, email, display_name, photo_url, provider, is_banned, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
      ).run(user.uid, user.email, user.name, user.picture ?? null, user.provider, now, now);
    } else {
      db.prepare(
        'UPDATE users SET email = ?, display_name = ?, photo_url = COALESCE(?, photo_url), last_seen_at = ? WHERE uid = ?'
      ).run(user.email, user.name, user.picture ?? null, now, user.uid);
    }

    req.authUser = user;
    next();
  } catch (err) {
    if (viaCookie) {
      clearUserSessionCookie(res);
    }
    const msg = err instanceof Error ? err.message : 'Invalid session token';
    res.status(401).json({ error: `Authentication failed: ${msg}` });
  }
}

export function requireAdminAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  let token: string | null = null;
  let viaCookie = false;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else {
    token = extractAdminCookie(req);
    viaCookie = Boolean(token);
  }

  if (!token) {
    res.status(401).json({ error: 'Missing administrator token' });
    return;
  }

  if (viaCookie && !isTrustedCookieCsrf(req)) {
    res.status(403).json({ error: 'Cross-site request validation failed' });
    return;
  }

  const verified = verifyAdminToken(token);
  if (!verified) {
    res.status(401).json({ error: 'Invalid or expired administrator session' });
    return;
  }

  const row = db
    .prepare('SELECT id, username, must_change_password FROM admin_accounts WHERE id = ?')
    .get(verified.adminId) as { id: string; username: string; must_change_password: number } | undefined;

  if (!row) {
    res.status(401).json({ error: 'Administrator account no longer exists' });
    return;
  }

  req.adminSession = {
    adminId: row.id,
    username: row.username,
    mustChangePassword: row.must_change_password === 1,
  };
  next();
}
