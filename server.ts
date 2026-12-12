import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { db, initDatabase, writeAuditLog } from './server/db.ts';
import {
  clearAdminSessionCookie,
  clearUserSessionCookie,
  extractAdminCookie,
  extractUserCookie,
  hashPassword,
  initializeAdminFromEnv,
  requireAdminAuth,
  requireFirebaseUser,
  setAdminSessionCookie,
  setUserSessionCookie,
  signAdminToken,
  signUserToken,
  verifyAdminToken,
  verifyAnyUserToken,
  verifyFirebaseIdToken,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth.ts';
import {
  activatePackageVersion,
  deletePackageVersion,
  getActivePackageVersion,
  processUploadedZip,
  testPackageCompatibility,
} from './server/zipManager.ts';
import {
  attachWebSocketServer,
  getUserRuntimeSnapshot,
  handleUserConsoleCommand,
  recoverProcessesOnBoot,
  restartUserBot,
  shutdownAllWorkers,
  startExpirationScheduler,
  startUserBot,
  stopUserBot,
  stopWorkersForPackage,
} from './server/worker.ts';
import { ensurePythonRuntime } from './server/pythonRuntime.ts';

const PORT = Number(process.env.PORT || 3000);
const UPLOAD_TMP_DIR = path.resolve(process.cwd(), 'data', 'uploads_tmp');

if (!fs.existsSync(UPLOAD_TMP_DIR)) {
  fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
}

initDatabase();
initializeAdminFromEnv();
recoverProcessesOnBoot();
startExpirationScheduler();
void ensurePythonRuntime().catch((err) => {
  console.warn('[ABIT] Background Python runtime warmup skipped:', err instanceof Error ? err.message : err);
});

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please wait and try again.' },
});

const controlLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many bot control requests. Slow down.' },
});

const consoleLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many console inputs. Slow down.' },
});

const upload = multer({
  dest: UPLOAD_TMP_DIR,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB max ZIP upload
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const isZipMime =
      file.mimetype === 'application/zip' ||
      file.mimetype === 'application/x-zip-compressed' ||
      file.mimetype === 'multipart/x-zip';
    if (ext !== '.zip' && !isZipMime) {
      cb(new Error('Only .zip archives are accepted.'));
      return;
    }
    cb(null, true);
  },
});

function cleanupTempFile(filePath?: string): void {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: Date.now() });
});

// ==========================================
// EMAIL / PASSWORD USER AUTH ENDPOINTS
// ==========================================

app.post('/api/auth/register', authLimiter, (req, res) => {
  const body = req.body as { displayName?: unknown; email?: unknown; password?: unknown };
  const displayName = typeof body?.displayName === 'string' ? body.displayName.trim() : '';
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (displayName.length < 2 || displayName.length > 80) {
    res.status(400).json({ error: 'Operator name must be 2-80 characters.' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 180) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'Password must be at least 6 characters.' });
    return;
  }

  const existing = db
    .prepare('SELECT uid, provider, password_hash FROM users WHERE lower(email) = ?')
    .get(email) as { uid: string; provider: string; password_hash: string | null } | undefined;

  if (existing && existing.password_hash) {
    res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.' });
    return;
  }

  const now = Date.now();
  const { hash, salt } = hashPassword(password);
  const uid = existing?.uid || `usr_${crypto.randomBytes(10).toString('hex')}`;

  if (existing) {
    db.prepare(
      'UPDATE users SET display_name = ?, password_hash = ?, password_salt = ?, last_seen_at = ? WHERE uid = ?'
    ).run(displayName, hash, salt, now, uid);
  } else {
    db.prepare(
      'INSERT INTO users (uid, email, display_name, photo_url, provider, password_hash, password_salt, is_banned, created_at, last_seen_at) VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?, ?)'
    ).run(uid, email, displayName, 'password', hash, salt, now, now);
  }

  const token = signUserToken(uid);
  setUserSessionCookie(res, token);
  writeAuditLog('USER', uid, 'USER_REGISTER', email, 'Created email/password account');

  res.json({
    ok: true,
    token,
    user: {
      uid,
      email,
      displayName,
      photoURL: null,
      provider: 'password',
    },
  });
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  const body = req.body as { email?: unknown; password?: unknown };
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!email || !password) {
    res.status(400).json({ error: 'Email and password are required.' });
    return;
  }

  const user = db
    .prepare(
      'SELECT uid, email, display_name, photo_url, provider, password_hash, password_salt, is_banned FROM users WHERE lower(email) = ?'
    )
    .get(email) as
    | {
        uid: string;
        email: string;
        display_name: string;
        photo_url: string | null;
        provider: string;
        password_hash: string | null;
        password_salt: string | null;
        is_banned: number;
      }
    | undefined;

  if (!user) {
    res.status(401).json({ error: 'Invalid email or password.' });
    return;
  }
  if (!user.password_hash || !user.password_salt) {
    res.status(401).json({
      error: 'This email is linked to Google Sign-In. Please click "Continue with Google".',
    });
    return;
  }
  if (user.is_banned === 1) {
    res.status(403).json({ error: 'Account suspended by guild administrator.' });
    return;
  }
  if (!verifyPassword(password, user.password_hash, user.password_salt)) {
    res.status(401).json({ error: 'Invalid email or password.' });
    return;
  }

  db.prepare('UPDATE users SET last_seen_at = ? WHERE uid = ?').run(Date.now(), user.uid);
  const token = signUserToken(user.uid);
  setUserSessionCookie(res, token);
  writeAuditLog('USER', user.uid, 'USER_LOGIN', user.email, 'Signed in with email/password');

  res.json({
    ok: true,
    token,
    user: {
      uid: user.uid,
      email: user.email,
      displayName: user.display_name,
      photoURL: user.photo_url,
      provider: user.provider,
    },
  });
});

app.post('/api/auth/google-session', authLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const bodyToken = (req.body as { idToken?: unknown })?.idToken;
    const idToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : typeof bodyToken === 'string'
        ? bodyToken.trim()
        : '';

    if (!idToken) {
      res.status(401).json({ error: 'Missing Firebase Google token.' });
      return;
    }

    const fbUser = await verifyFirebaseIdToken(idToken);
    const now = Date.now();

    const existing = db
      .prepare('SELECT uid, is_banned FROM users WHERE uid = ?')
      .get(fbUser.uid) as { uid: string; is_banned: number } | undefined;

    if (existing && existing.is_banned === 1) {
      res.status(403).json({ error: 'Account suspended by guild administrator.' });
      return;
    }

    if (!existing) {
      db.prepare(
        'INSERT INTO users (uid, email, display_name, photo_url, provider, is_banned, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)'
      ).run(fbUser.uid, fbUser.email, fbUser.name, fbUser.picture ?? null, fbUser.provider, now, now);
    } else {
      db.prepare(
        'UPDATE users SET email = ?, display_name = ?, photo_url = COALESCE(?, photo_url), last_seen_at = ? WHERE uid = ?'
      ).run(fbUser.email, fbUser.name, fbUser.picture ?? null, now, fbUser.uid);
    }

    const persistentToken = signUserToken(fbUser.uid);
    setUserSessionCookie(res, persistentToken);
    writeAuditLog('USER', fbUser.uid, 'USER_GOOGLE_SESSION', fbUser.email, 'Issued persistent device session');

    res.json({
      ok: true,
      token: persistentToken,
      user: {
        uid: fbUser.uid,
        email: fbUser.email,
        displayName: fbUser.name,
        photoURL: fbUser.picture ?? null,
        provider: fbUser.provider,
      },
    });
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Google session exchange failed.' });
  }
});

app.get('/api/auth/session', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const cookieToken = extractUserCookie(req);
    const token = bearer || cookieToken;
    if (!token) {
      res.json({ authenticated: false });
      return;
    }
    const user = await verifyAnyUserToken(token);
    res.json({
      authenticated: true,
      token,
      user: {
        uid: user.uid,
        email: user.email,
        displayName: user.name,
        photoURL: user.picture ?? null,
        provider: user.provider,
      },
    });
  } catch {
    res.json({ authenticated: false });
  }
});

app.post('/api/auth/logout', (_req, res) => {
  clearUserSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/auth/reset-password', authLimiter, (req, res) => {
  const body = req.body as { email?: unknown; recoveryCode?: unknown; newPassword?: unknown };
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const recoveryCode = typeof body?.recoveryCode === 'string' ? body.recoveryCode.trim().toUpperCase() : '';
  const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

  if (!email || !recoveryCode || newPassword.length < 6) {
    res.status(400).json({ error: 'Email, recovery code, and a new password (min 6 chars) are required.' });
    return;
  }

  const user = db
    .prepare('SELECT uid, reset_code_hash, reset_expires_at FROM users WHERE lower(email) = ?')
    .get(email) as { uid: string; reset_code_hash: string | null; reset_expires_at: number | null } | undefined;

  if (!user || !user.reset_code_hash || !user.reset_expires_at || user.reset_expires_at < Date.now()) {
    res.status(400).json({ error: 'Invalid or expired recovery code. Ask an administrator to issue a recovery code.' });
    return;
  }

  const incomingHash = crypto.createHash('sha256').update(recoveryCode).digest('hex');
  const bufA = Buffer.from(incomingHash, 'hex');
  const bufB = Buffer.from(user.reset_code_hash, 'hex');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    res.status(400).json({ error: 'Invalid recovery code.' });
    return;
  }

  const { hash, salt } = hashPassword(newPassword);
  db.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, reset_code_hash = NULL, reset_expires_at = NULL, last_seen_at = ? WHERE uid = ?'
  ).run(hash, salt, Date.now(), user.uid);

  writeAuditLog('USER', user.uid, 'USER_PASSWORD_RESET', email, 'Completed password recovery');
  res.json({ ok: true });
});

// ==========================================
// USER BOT & LICENSE ENDPOINTS
// ==========================================

app.get('/api/bot/status', requireFirebaseUser, (req: AuthenticatedRequest, res) => {
  const uid = req.authUser!.uid;
  const snapshot = getUserRuntimeSnapshot(uid);
  const logs = db
    .prepare(
      'SELECT id, uid, level, message, created_at as createdAt FROM execution_logs WHERE uid = ? ORDER BY id DESC LIMIT 250'
    )
    .all(uid)
    .reverse();

  res.json({ state: snapshot, logs });
});

app.post('/api/bot/start', requireFirebaseUser, controlLimiter, async (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  const body = req.body as { keyCode?: unknown };
  const keyCode = typeof body?.keyCode === 'string' ? body.keyCode.trim() : undefined;

  try {
    const state = await startUserBot(user.uid, user.email, keyCode);
    res.json({ ok: true, state });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to start bot worker';
    res.status(400).json({ error: msg });
  }
});

app.post('/api/bot/stop', requireFirebaseUser, controlLimiter, async (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  try {
    const state = await stopUserBot(
      user.uid,
      'EXPIRED',
      `Stopped by ${user.email} — access key expired.`,
      true
    );
    res.json({ ok: true, state });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to stop bot worker';
    res.status(400).json({ error: msg });
  }
});

app.post('/api/bot/restart', requireFirebaseUser, controlLimiter, async (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  try {
    const state = await stopUserBot(
      user.uid,
      'EXPIRED',
      `Restart requested by ${user.email} — access key expired. Enter a new key to start.`,
      true
    );
    res.json({ ok: true, state, requireNewKey: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to restart bot worker';
    res.status(400).json({ error: msg });
  }
});

app.post('/api/bot/clear-logs', requireFirebaseUser, (req: AuthenticatedRequest, res) => {
  const uid = req.authUser!.uid;
  db.prepare('DELETE FROM execution_logs WHERE uid = ?').run(uid);
  res.json({ ok: true });
});

app.post('/api/bot/console', requireFirebaseUser, consoleLimiter, async (req: AuthenticatedRequest, res) => {
  const user = req.authUser!;
  const body = req.body as { command?: unknown };
  const command = typeof body?.command === 'string' ? body.command : '';

  try {
    const result = await handleUserConsoleCommand(user.uid, user.email, command);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Console command failed.' });
  }
});

// ==========================================
// ADMIN AUTHENTICATION ENDPOINTS
// ==========================================

app.get('/api/admin/status', (_req, res) => {
  const envConfigured = Boolean(process.env.ADMIN_INITIAL_PASSWORD && process.env.ADMIN_INITIAL_PASSWORD.trim());
  const countRow = db.prepare('SELECT COUNT(*) as cnt FROM admin_accounts').get() as { cnt: number };
  res.json({
    setupRequired: !envConfigured && countRow.cnt === 0,
    envConfigured,
  });
});

app.get('/api/admin/session', (req, res) => {
  const authHeader = req.headers.authorization;
  const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const cookieToken = extractAdminCookie(req);
  const token = bearer || cookieToken;
  if (!token) {
    res.json({ authenticated: false });
    return;
  }
  const verified = verifyAdminToken(token);
  if (!verified) {
    res.json({ authenticated: false });
    return;
  }
  const row = db
    .prepare('SELECT id, username, must_change_password FROM admin_accounts WHERE id = ?')
    .get(verified.adminId) as { id: string; username: string; must_change_password: number } | undefined;

  if (!row) {
    res.json({ authenticated: false });
    return;
  }
  res.json({
    authenticated: true,
    token,
    admin: {
      username: row.username,
      mustChangePassword: row.must_change_password === 1,
    },
  });
});

app.post('/api/admin/logout', (_req, res) => {
  clearAdminSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/admin/setup', authLimiter, (req, res) => {
  const envConfigured = Boolean(process.env.ADMIN_INITIAL_PASSWORD && process.env.ADMIN_INITIAL_PASSWORD.trim());
  const countRow = db.prepare('SELECT COUNT(*) as cnt FROM admin_accounts').get() as { cnt: number };
  if (envConfigured || countRow.cnt > 0) {
    res.status(403).json({ error: 'Administrator account is already initialized.' });
    return;
  }

  const body = req.body as { username?: unknown; password?: unknown };
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!/^[a-zA-Z0-9_.\-]{3,32}$/.test(username)) {
    res.status(400).json({ error: 'Username must be 3-32 characters (letters, numbers, _, ., -).' });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: 'Administrator password must be between 8 and 128 characters.' });
    return;
  }

  const { hash, salt } = hashPassword(password);
  const now = Date.now();
  const adminId = `admin_${crypto.randomBytes(6).toString('hex')}`;

  db.prepare(
    'INSERT INTO admin_accounts (id, username, password_hash, salt, must_change_password, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
  ).run(adminId, username, hash, salt, now, now, now);

  writeAuditLog('ADMIN', username, 'ADMIN_FIRST_SETUP', adminId, 'Completed first-run administrator setup');
  const token = signAdminToken(adminId, username);
  setAdminSessionCookie(res, token);

  res.json({
    ok: true,
    token,
    admin: { username, mustChangePassword: false },
  });
});

app.post('/api/admin/login', authLimiter, (req, res) => {
  const body = req.body as { username?: unknown; password?: unknown };
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  const exactAdmin = db
    .prepare('SELECT * FROM admin_accounts WHERE LOWER(username) = LOWER(?) LIMIT 1')
    .get(username) as
    | {
        id: string;
        username: string;
        password_hash: string;
        salt: string;
        must_change_password: number;
      }
    | undefined;

  const admin =
    exactAdmin ||
    (db
      .prepare(
        "SELECT * FROM admin_accounts WHERE LOWER(REPLACE(username, ' ', '')) = LOWER(REPLACE(?, ' ', '')) ORDER BY created_at ASC LIMIT 1"
      )
      .get(username) as
      | {
          id: string;
          username: string;
          password_hash: string;
          salt: string;
          must_change_password: number;
        }
      | undefined);

  if (!admin || !verifyPassword(password, admin.password_hash, admin.salt)) {
    writeAuditLog('SYSTEM', 'auth', 'ADMIN_LOGIN_FAILED', username || 'unknown', 'Invalid admin credentials');
    res.status(401).json({ error: 'Invalid administrator credentials.' });
    return;
  }

  const now = Date.now();
  db.prepare('UPDATE admin_accounts SET last_login_at = ? WHERE id = ?').run(now, admin.id);
  writeAuditLog('ADMIN', admin.username, 'ADMIN_LOGIN_SUCCESS', admin.id, 'Signed in to Admin Portal');

  const token = signAdminToken(admin.id, admin.username);
  setAdminSessionCookie(res, token);
  res.json({
    ok: true,
    token,
    admin: {
      username: admin.username,
      mustChangePassword: admin.must_change_password === 1,
    },
  });
});

app.post('/api/admin/login-google', authLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Firebase Google token.' });
      return;
    }
    const idToken = authHeader.slice(7).trim();
    const fbUser = await verifyFirebaseIdToken(idToken);
    const ownerEmail = (process.env.ADMIN_OWNER_EMAIL || 'abitbot8@gmail.com').trim().toLowerCase();

    if (!fbUser.emailVerified || fbUser.email.toLowerCase() !== ownerEmail) {
      writeAuditLog('SYSTEM', 'auth', 'ADMIN_GOOGLE_DENIED', fbUser.email, 'Non-owner email attempted admin login');
      res.status(403).json({
        error: `Google account ${fbUser.email} is not authorized as owner admin (${ownerEmail}).`,
      });
      return;
    }

    const adminId = `admin_owner_${fbUser.uid}`;
    const existing = db.prepare('SELECT id, username FROM admin_accounts WHERE id = ?').get(adminId) as
      | { id: string; username: string }
      | undefined;

    const now = Date.now();
    if (!existing) {
      const placeholder = hashPassword(crypto.randomBytes(24).toString('hex'));
      db.prepare(
        'INSERT INTO admin_accounts (id, username, password_hash, salt, must_change_password, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
      ).run(adminId, fbUser.email, placeholder.hash, placeholder.salt, now, now, now);
    } else {
      db.prepare('UPDATE admin_accounts SET last_login_at = ? WHERE id = ?').run(now, adminId);
    }

    writeAuditLog('ADMIN', fbUser.email, 'ADMIN_GOOGLE_LOGIN', adminId, 'Owner verified via Google OAuth');
    const token = signAdminToken(adminId, fbUser.email);
    setAdminSessionCookie(res, token);
    res.json({
      ok: true,
      token,
      admin: { username: fbUser.email, mustChangePassword: false },
    });
  } catch (err) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Google admin verification failed.' });
  }
});

app.post('/api/admin/change-password', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const session = req.adminSession!;
  const body = req.body as { currentPassword?: unknown; newPassword?: unknown };
  const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

  if (newPassword.length < 8 || newPassword.length > 128) {
    res.status(400).json({ error: 'New password must be between 8 and 128 characters.' });
    return;
  }

  const row = db
    .prepare('SELECT password_hash, salt FROM admin_accounts WHERE id = ?')
    .get(session.adminId) as { password_hash: string; salt: string } | undefined;

  if (!row || !verifyPassword(currentPassword, row.password_hash, row.salt)) {
    res.status(401).json({ error: 'Current password is incorrect.' });
    return;
  }

  const { hash, salt } = hashPassword(newPassword);
  db.prepare(
    'UPDATE admin_accounts SET password_hash = ?, salt = ?, must_change_password = 0, updated_at = ? WHERE id = ?'
  ).run(hash, salt, Date.now(), session.adminId);

  writeAuditLog('ADMIN', session.username, 'ADMIN_PASSWORD_CHANGED', session.adminId, 'Updated administrator password');
  res.json({ ok: true });
});

app.post('/api/admin/credentials', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const session = req.adminSession!;
  const body = req.body as { username?: unknown; password?: unknown };
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  if (!/^[a-zA-Z0-9_.\- ]{3,32}$/.test(username)) {
    res.status(400).json({ error: 'Username must be 3-32 characters.' });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: 'Admin password / login key must be 8-128 characters.' });
    return;
  }

  const { hash, salt } = hashPassword(password);
  const now = Date.now();
  const primary = db.prepare('SELECT id FROM admin_accounts WHERE id = ?').get('admin-primary') as
    | { id: string }
    | undefined;

  if (primary) {
    db.prepare(
      'UPDATE admin_accounts SET username = ?, password_hash = ?, salt = ?, must_change_password = 0, updated_at = ? WHERE id = ?'
    ).run(username, hash, salt, now, 'admin-primary');
  } else {
    db.prepare(
      'INSERT INTO admin_accounts (id, username, password_hash, salt, must_change_password, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)'
    ).run('admin-primary', username, hash, salt, now, now, now);
  }

  writeAuditLog('ADMIN', session.username, 'ADMIN_CREDENTIALS_SET', username, 'Configured username/password credentials');
  res.json({ ok: true, username });
});

// ==========================================
// ADMIN MANAGEMENT ENDPOINTS
// ==========================================

app.get('/api/admin/overview', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const keys = db
    .prepare('SELECT * FROM access_keys ORDER BY created_at DESC LIMIT 200')
    .all();

  const users = db
    .prepare(
      `SELECT u.*, bp.status as bot_status, bp.pid as bot_pid
       FROM users u
       LEFT JOIN bot_processes bp ON bp.uid = u.uid
       ORDER BY u.last_seen_at DESC LIMIT 200`
    )
    .all();

  const processes = db
    .prepare(
      `SELECT bp.*, u.email, u.display_name, pv.version_label, ak.key_code, ak.expires_at
       FROM bot_processes bp
       LEFT JOIN users u ON u.uid = bp.uid
       LEFT JOIN package_versions pv ON pv.id = bp.package_version_id
       LEFT JOIN access_keys ak ON ak.id = bp.key_id
       ORDER BY bp.updated_at DESC`
    )
    .all();

  const versions = db
    .prepare('SELECT * FROM package_versions ORDER BY created_at DESC LIMIT 50')
    .all();

  const activePackage = getActivePackageVersion();

  const uploadHistory = db
    .prepare('SELECT * FROM upload_history ORDER BY created_at DESC LIMIT 100')
    .all();

  const auditLogs = db
    .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100')
    .all();

  res.json({
    admin: req.adminSession,
    keys,
    users,
    processes,
    versions,
    activePackage,
    uploadHistory,
    auditLogs,
  });
});

app.post('/api/admin/keys/generate', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const body = req.body as {
    durationSeconds?: unknown;
    durationLabel?: unknown;
    quantity?: unknown;
    maxUses?: unknown;
    assignedEmail?: unknown;
  };

  const durationSeconds = Number(body?.durationSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 60 || durationSeconds > 365 * 24 * 3600) {
    res.status(400).json({ error: 'Duration must be between 60 seconds and 365 days.' });
    return;
  }

  const quantity = Math.min(25, Math.max(1, Math.floor(Number(body?.quantity) || 1)));
  const maxUses = Math.min(100, Math.max(1, Math.floor(Number(body?.maxUses) || 1)));
  const durationLabel =
    typeof body?.durationLabel === 'string' && body.durationLabel.trim()
      ? body.durationLabel.trim().slice(0, 40)
      : `${Math.round(durationSeconds / 60)}m`;

  const assignedEmail =
    typeof body?.assignedEmail === 'string' && body.assignedEmail.trim()
      ? body.assignedEmail.trim().slice(0, 180)
      : null;

  let assignedUid: string | null = null;
  if (assignedEmail) {
    const userRow = db.prepare('SELECT uid FROM users WHERE LOWER(email) = LOWER(?)').get(assignedEmail) as
      | { uid: string }
      | undefined;
    if (userRow) assignedUid = userRow.uid;
  }

  const now = Date.now();
  const createdKeys: Array<{ id: string; keyCode: string; durationLabel: string }> = [];
  const fullKeys: Array<Record<string, unknown>> = [];

  const insertStmt = db.prepare(
    `INSERT INTO access_keys (
      id, key_code, duration_seconds, duration_label, max_uses, uses_count, status,
      assigned_uid, assigned_email, activated_at, expires_at, revoked_at, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, 'UNUSED', ?, ?, NULL, NULL, NULL, ?, ?)`
  );

  const tx = db.transaction(() => {
    for (let i = 0; i < quantity; i++) {
      const id = `key_${now}_${crypto.randomBytes(4).toString('hex')}`;
      const seg1 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const seg2 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const seg3 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const keyCode = `ABIT-${seg1}-${seg2}-${seg3}`;
      const durSec = Math.floor(durationSeconds);

      insertStmt.run(
        id,
        keyCode,
        durSec,
        durationLabel,
        maxUses,
        assignedUid,
        assignedEmail,
        admin.username,
        now
      );
      createdKeys.push({ id, keyCode, durationLabel });
      fullKeys.push({
        id,
        key_code: keyCode,
        duration_seconds: durSec,
        duration_label: durationLabel,
        max_uses: maxUses,
        uses_count: 0,
        status: 'UNUSED',
        assigned_uid: assignedUid,
        assigned_email: assignedEmail,
        activated_at: null,
        expires_at: null,
        created_by: admin.username,
        created_at: now,
      });
    }
  });
  tx();

  writeAuditLog(
    'ADMIN',
    admin.username,
    'KEYS_GENERATED',
    `${createdKeys.length} key(s)`,
    `Duration: ${durationLabel}, maxUses: ${maxUses}`
  );
  res.json({ ok: true, keys: createdKeys, fullKeys });
});

app.post('/api/admin/keys/:keyId/revoke', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const keyId = String(req.params.keyId || '').trim();
  const key = db.prepare('SELECT * FROM access_keys WHERE id = ?').get(keyId) as
    | { id: string; key_code: string; assigned_uid: string | null; status: string }
    | undefined;

  if (!key) {
    res.status(404).json({ error: 'Access key not found.' });
    return;
  }

  const now = Date.now();
  db.prepare("UPDATE access_keys SET status = 'REVOKED', revoked_at = ? WHERE id = ?").run(now, keyId);
  writeAuditLog('ADMIN', admin.username, 'KEY_REVOKED', key.key_code, 'Revoked key from Admin Portal');

  if (key.assigned_uid) {
    await stopUserBot(key.assigned_uid, 'STOPPED', `Access key ${key.key_code} was revoked by administrator.`);
  }

  res.json({ ok: true });
});

app.delete('/api/admin/keys/:keyId', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const keyId = String(req.params.keyId || '').trim();
  const key = db.prepare('SELECT * FROM access_keys WHERE id = ?').get(keyId) as
    | { id: string; key_code: string; assigned_uid: string | null; status: string }
    | undefined;

  if (!key) {
    res.status(404).json({ error: 'Access key not found.' });
    return;
  }

  if (key.assigned_uid && key.status === 'ACTIVE') {
    await stopUserBot(key.assigned_uid, 'STOPPED', `Access key ${key.key_code} was deleted by administrator.`);
  }

  db.prepare('UPDATE bot_processes SET key_id = NULL WHERE key_id = ?').run(keyId);
  db.prepare('DELETE FROM access_keys WHERE id = ?').run(keyId);
  writeAuditLog('ADMIN', admin.username, 'KEY_DELETED', key.key_code, 'Deleted access key from Admin Portal');
  res.json({ ok: true });
});

app.post('/api/admin/users/:uid/ban', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const uid = String(req.params.uid || '').trim();
  const body = req.body as { banned?: unknown };
  const banned = Boolean(body?.banned);

  const user = db.prepare('SELECT uid, email FROM users WHERE uid = ?').get(uid) as
    | { uid: string; email: string }
    | undefined;
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  db.prepare('UPDATE users SET is_banned = ? WHERE uid = ?').run(banned ? 1 : 0, uid);
  if (banned) {
    await stopUserBot(uid, 'STOPPED', 'Account suspended by administrator.');
  }
  writeAuditLog('ADMIN', admin.username, banned ? 'USER_BANNED' : 'USER_UNBANNED', user.email, `UID: ${uid}`);
  res.json({ ok: true });
});

app.delete('/api/admin/users/:uid', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const uid = String(req.params.uid || '').trim();

  const user = db.prepare('SELECT uid, email FROM users WHERE uid = ?').get(uid) as
    | { uid: string; email: string }
    | undefined;
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  await stopUserBot(uid, 'STOPPED', 'Account removed by administrator.');
  db.prepare('DELETE FROM execution_logs WHERE uid = ?').run(uid);
  db.prepare('DELETE FROM user_sessions WHERE uid = ?').run(uid);
  db.prepare('DELETE FROM bot_processes WHERE uid = ?').run(uid);
  db.prepare('UPDATE access_keys SET assigned_uid = NULL, assigned_email = NULL WHERE assigned_uid = ?').run(uid);
  db.prepare('DELETE FROM users WHERE uid = ?').run(uid);

  writeAuditLog('ADMIN', admin.username, 'USER_DELETED', user.email, `Deleted operator ${uid}`);
  res.json({ ok: true });
});

app.post('/api/admin/users/:uid/reset-code', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const uid = String(req.params.uid || '').trim();
  const user = db.prepare('SELECT uid, email FROM users WHERE uid = ?').get(uid) as
    | { uid: string; email: string }
    | undefined;
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const code = `ABIT-REC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  const expiresAt = Date.now() + 15 * 60 * 1000;

  db.prepare('UPDATE users SET reset_code_hash = ?, reset_expires_at = ? WHERE uid = ?').run(
    codeHash,
    expiresAt,
    uid
  );

  writeAuditLog('ADMIN', admin.username, 'USER_RESET_CODE_ISSUED', user.email, `Issued 15m recovery code for ${uid}`);
  res.json({ ok: true, recoveryCode: code, expiresAt });
});

app.post('/api/admin/processes/:uid/stop', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const uid = String(req.params.uid || '').trim();
  const state = await stopUserBot(uid, 'STOPPED', `Stopped by administrator (${admin.username})`);
  res.json({ ok: true, state });
});

app.post('/api/admin/processes/:uid/restart', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const uid = String(req.params.uid || '').trim();
  const user = db.prepare('SELECT email FROM users WHERE uid = ?').get(uid) as { email: string } | undefined;
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  try {
    const state = await restartUserBot(uid, user.email);
    writeAuditLog('ADMIN', admin.username, 'ADMIN_RESTART_BOT', uid, 'Restarted user worker');
    res.json({ ok: true, state });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to restart process' });
  }
});

app.get('/api/admin/processes/:uid/logs', requireAdminAuth, (req, res) => {
  const uid = String(req.params.uid || '').trim();
  const logs = db
    .prepare(
      'SELECT id, uid, level, message, created_at as createdAt FROM execution_logs WHERE uid = ? ORDER BY id DESC LIMIT 150'
    )
    .all(uid)
    .reverse();
  res.json({ logs });
});

// ==========================================
// ADMIN BOT ZIP PACKAGE MANAGEMENT ENDPOINTS
// ==========================================

app.post(
  '/api/admin/packages/upload',
  requireAdminAuth,
  (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ error: err.message || 'ZIP upload failed.' });
        return;
      }
      next();
    });
  },
  async (req: AuthenticatedRequest, res) => {
    const admin = req.adminSession!;
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'No ZIP file provided.' });
      return;
    }

    const mode = req.body?.mode === 'REPLACE' ? 'REPLACE' : 'UPLOAD';
    const versionLabel = typeof req.body?.versionLabel === 'string' ? req.body.versionLabel : undefined;

    try {
      let version = await processUploadedZip(file.path, file.originalname, admin.username, mode, versionLabel);
      cleanupTempFile(file.path);
      if (version.validation_status === 'VALIDATED') {
        try {
          version = await testPackageCompatibility(version.id, admin.username);
        } catch {
          // best-effort dependency setup
        }
        try {
          version = activatePackageVersion(version.id, admin.username, 'ACTIVATE');
        } catch {
          // keep uploaded version record even if activation step throws
        }
      }
      res.json({ ok: true, version });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ZIP upload failed.';
      db.prepare(
        'INSERT INTO upload_history (id, version_id, filename, file_size, sha256, action, status, details, actor, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        `uh_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        file.originalname,
        file.size,
        'rejected',
        mode,
        'FAILED',
        msg,
        admin.username,
        Date.now()
      );
      cleanupTempFile(file.path);
      res.status(400).json({ error: msg });
    }
  }
);

app.post('/api/admin/packages/:versionId/test', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const versionId = String(req.params.versionId || '').trim();
  const body = req.body as { entryPoint?: unknown };
  const entryPoint = typeof body?.entryPoint === 'string' ? body.entryPoint : undefined;

  try {
    const version = await testPackageCompatibility(versionId, admin.username, entryPoint);
    res.json({ ok: true, version });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Package preparation failed.' });
  }
});

app.post('/api/admin/packages/:versionId/activate', requireAdminAuth, (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const versionId = String(req.params.versionId || '').trim();
  const body = req.body as { mode?: unknown };
  const actionType = body?.mode === 'ROLLBACK' ? 'ROLLBACK' : 'ACTIVATE';

  try {
    const version = activatePackageVersion(versionId, admin.username, actionType);
    res.json({ ok: true, version });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Package activation failed.' });
  }
});

app.delete('/api/admin/packages/:versionId', requireAdminAuth, async (req: AuthenticatedRequest, res) => {
  const admin = req.adminSession!;
  const versionId = String(req.params.versionId || '').trim();

  try {
    await stopWorkersForPackage(versionId);
    const result = deletePackageVersion(versionId, admin.username);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete ZIP package.' });
  }
});

// ==========================================
// HTTP + WEBSOCKET + VITE SERVER BOOTSTRAP
// ==========================================

const server = http.createServer(app);
attachWebSocketServer(server);

async function startServer(): Promise<void> {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`ABIT FFYT GUILD BOTS server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();

process.on('SIGINT', () => {
  shutdownAllWorkers();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdownAllWorkers();
  process.exit(0);
});
