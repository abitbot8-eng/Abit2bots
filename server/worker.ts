import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import type { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { db, writeAuditLog } from './db.ts';
import { extractUserCookie, verifyAdminToken, verifyAnyUserToken } from './auth.ts';
import { ensurePythonRuntime } from './pythonRuntime.ts';
import {
  getActivePackageVersion,
  getPackageSitePackagesDir,
  installPythonPackagesForVersion,
  mapPythonModuleToPyPI,
  testPackageCompatibility,
} from './zipManager.ts';

const WORKSPACES_DIR = path.resolve(process.cwd(), 'runtime', 'workspaces');
if (!fs.existsSync(WORKSPACES_DIR)) {
  fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
}

interface ActiveWorker {
  proc: ChildProcess;
  uid: string;
  versionId: string;
  keyId: string;
  startedAt: number;
  stopping: boolean;
}

const activeWorkers = new Map<string, ActiveWorker>();
const userSockets = new Map<string, Set<WebSocket>>();
const adminWatchSockets = new Map<WebSocket, string | null>(); // ws -> targetUid or null (all)
const logInsertCounts = new Map<string, number>();

let expirationTimer: NodeJS.Timeout | null = null;

export interface UserRuntimeSnapshot {
  botStatus: 'STOPPED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'EXPIRED' | 'ERROR';
  pid: number | null;
  startedAt: number | null;
  activePackage: {
    id: string;
    versionLabel: string;
    filename: string;
    entryPoint: string | null;
    compatibilityStatus: string;
    lastTestedAt: number | null;
  } | null;
  accessKey: {
    id: string;
    keyCode: string;
    durationLabel: string;
    status: string;
    activatedAt: number | null;
    expiresAt: number | null;
    remainingSeconds: number;
  } | null;
}

function appendExecutionLog(
  uid: string,
  level: 'INFO' | 'STDOUT' | 'STDERR' | 'SYSTEM' | 'ERROR',
  message: string,
  allowBlank = false
): void {
  const now = Date.now();
  const cleanMsg = message.replace(/\r?\n$/, '');
  if (!allowBlank && !cleanMsg) return;

  const storedMsg = cleanMsg === '' ? ' ' : cleanMsg;
  const info = db
    .prepare('INSERT INTO execution_logs (uid, level, message, created_at) VALUES (?, ?, ?, ?)')
    .run(uid, level, storedMsg, now);

  // Prune per-user logs periodically (every 50 inserts) to avoid SQLite stalls on fast bot output
  const count = (logInsertCounts.get(uid) ?? 0) + 1;
  if (count >= 50) {
    logInsertCounts.set(uid, 0);
    db.prepare(
      'DELETE FROM execution_logs WHERE uid = ? AND id NOT IN (SELECT id FROM execution_logs WHERE uid = ? ORDER BY id DESC LIMIT 500)'
    ).run(uid, uid);
  } else {
    logInsertCounts.set(uid, count);
  }

  const payload = JSON.stringify({
    type: 'log',
    entry: {
      id: Number(info.lastInsertRowid),
      uid,
      level,
      message: storedMsg,
      createdAt: now,
    },
  });

  broadcastToUserAndAdmins(uid, payload);
}

function broadcastToUserAndAdmins(uid: string, payload: string): void {
  const sockets = userSockets.get(uid);
  if (sockets) {
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }
  for (const [adminWs, targetUid] of adminWatchSockets.entries()) {
    if (adminWs.readyState === WebSocket.OPEN && (!targetUid || targetUid === uid)) {
      adminWs.send(payload);
    }
  }
}

export function getUserRuntimeSnapshot(uid: string): UserRuntimeSnapshot {
  const now = Date.now();
  const activePkg = getActivePackageVersion();

  const procRow = db
    .prepare('SELECT * FROM bot_processes WHERE uid = ?')
    .get(uid) as
    | {
        uid: string;
        package_version_id: string | null;
        key_id: string | null;
        pid: number | null;
        status: UserRuntimeSnapshot['botStatus'];
        started_at: number | null;
      }
    | undefined;

  const keyRow = db
    .prepare(
      `SELECT * FROM access_keys
       WHERE assigned_uid = ? AND status IN ('ACTIVE', 'EXPIRED', 'REVOKED')
       ORDER BY COALESCE(activated_at, created_at) DESC LIMIT 1`
    )
    .get(uid) as
    | {
        id: string;
        key_code: string;
        duration_label: string;
        status: string;
        activated_at: number | null;
        expires_at: number | null;
      }
    | undefined;

  let remainingSeconds = 0;
  let effectiveKeyStatus = keyRow?.status ?? null;
  if (keyRow && keyRow.status === 'ACTIVE' && keyRow.expires_at) {
    remainingSeconds = Math.max(0, Math.floor((keyRow.expires_at - now) / 1000));
    if (remainingSeconds === 0) {
      effectiveKeyStatus = 'EXPIRED';
    }
  }

  return {
    botStatus: procRow?.status ?? 'STOPPED',
    pid: procRow?.pid ?? null,
    startedAt: procRow?.started_at ?? null,
    activePackage: activePkg
      ? {
          id: activePkg.id,
          versionLabel: activePkg.version_label,
          filename: activePkg.original_filename,
          entryPoint: activePkg.entry_point,
          compatibilityStatus: activePkg.compatibility_status,
          lastTestedAt: activePkg.last_tested_at,
        }
      : null,
    accessKey: keyRow
      ? {
          id: keyRow.id,
          keyCode: keyRow.key_code,
          durationLabel: keyRow.duration_label,
          status: effectiveKeyStatus || keyRow.status,
          activatedAt: keyRow.activated_at,
          expiresAt: keyRow.expires_at,
          remainingSeconds,
        }
      : null,
  };
}

function pushSnapshot(uid: string): void {
  const snapshot = getUserRuntimeSnapshot(uid);
  broadcastToUserAndAdmins(uid, JSON.stringify({ type: 'state', state: snapshot }));
}

const PRESERVED_RUNTIME_FILES = new Set([
  'accounts.json',
  'token_cache.json',
  'devices.json',
  'glory.json',
  'clan_history.json',
  'clan_state.json',
  'users.json',
  'coupons.json',
  'notices.json',
  'teams',
]);

function syncUserWorkspace(uid: string, sourceDir: string, packageVersionId: string): string {
  const safeUid = uid.replace(/[^a-zA-Z0-9_\-]/g, '_');
  const workspaceDir = path.join(WORKSPACES_DIR, safeUid);
  if (!fs.existsSync(workspaceDir)) {
    fs.mkdirSync(workspaceDir, { recursive: true });
  }

  const prevProc = db
    .prepare('SELECT package_version_id FROM bot_processes WHERE uid = ?')
    .get(uid) as { package_version_id: string | null } | undefined;
  const isSameVersion = prevProc?.package_version_id === packageVersionId;

  // Remove old code modules while preserving generated bot state files when re-running the same package version
  for (const item of fs.readdirSync(workspaceDir)) {
    if (!isSameVersion || !PRESERVED_RUNTIME_FILES.has(item)) {
      fs.rmSync(path.join(workspaceDir, item), { recursive: true, force: true });
    }
  }
  for (const entry of fs.readdirSync(sourceDir)) {
    const srcPath = path.join(sourceDir, entry);
    const dstPath = path.join(workspaceDir, entry);
    if (isSameVersion && PRESERVED_RUNTIME_FILES.has(entry) && fs.existsSync(dstPath)) {
      continue;
    }
    fs.cpSync(srcPath, dstPath, { recursive: true });
  }
  return workspaceDir;
}

function cleanTerminalControlSequences(raw: string): string {
  return raw
    // Preserve CSI SGR color sequences (\x1b[...m), strip non-color CSI cursor/clear/erase codes
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\x07/g, '');
}

const PTY_RUNNER_SCRIPT = `
import ctypes, fcntl, os, pty, select, signal, struct, subprocess, sys, termios

entry = sys.argv[1]
node_bin = sys.argv[2] if len(sys.argv) > 2 else "node"

def _resolve_cmd():
    if entry.endswith(".sh"):
        shell_bin = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"
        return shell_bin, [shell_bin, entry]
    if entry.endswith(".js") or entry.endswith(".mjs"):
        return node_bin, [node_bin, entry]
    return sys.executable, [sys.executable, "-u", entry]

cmd_bin, cmd_argv = _resolve_cmd()

try:
    pid, master_fd = pty.fork()
except OSError:
    proc = subprocess.Popen(cmd_argv, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr)
    sys.exit(proc.wait())

if pid == 0:
    try:
        libc = ctypes.CDLL("libc.so.6")
        libc.prctl(1, signal.SIGKILL)
    except Exception:
        pass
    os.execv(cmd_bin, cmd_argv)

try:
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 80, 0, 0))
    attrs = termios.tcgetattr(master_fd)
    attrs[3] = attrs[3] & ~termios.ECHO
    termios.tcsetattr(master_fd, termios.TCSANOW, attrs)
except Exception:
    pass

def _forward_sig(signum, frame):
    try:
        os.kill(pid, signum)
    except ProcessLookupError:
        pass

signal.signal(signal.SIGTERM, _forward_sig)
signal.signal(signal.SIGINT, _forward_sig)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
stdin_open = True

while True:
    rfds = [master_fd] + ([stdin_fd] if stdin_open else [])
    try:
        r, _, _ = select.select(rfds, [], [], 0.2)
    except InterruptedError:
        continue
    if master_fd in r:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break
    if stdin_open and stdin_fd in r:
        try:
            data = os.read(stdin_fd, 4096)
            if not data:
                stdin_open = False
                try:
                    os.write(master_fd, b"\\x04")
                except OSError:
                    pass
            else:
                os.write(master_fd, data)
        except OSError:
            stdin_open = False

try:
    os.close(master_fd)
except OSError:
    pass

_, status = os.waitpid(pid, 0)
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(0)
`;

function createStreamLineEmitter(
  uid: string,
  level: 'STDOUT' | 'STDERR'
): { push: (chunk: Buffer) => void; flushAll: () => void } {
  let buffer = '';
  let promptTimer: NodeJS.Timeout | null = null;

  const emitRawLine = (rawLine: string, allowBlank: boolean) => {
    const cleaned = cleanTerminalControlSequences(rawLine).replace(/\r+$/, '');
    // Honor internal \r overwrites (progress spinners / live status lines) without wiping CRLF lines
    const parts = cleaned.split('\r');
    const resolved = parts[parts.length - 1] ?? '';
    if (!allowBlank && !resolved.replace(/\x1b\[[0-9;]*m/g, '').trim()) {
      return;
    }
    appendExecutionLog(uid, level, resolved, allowBlank);
  };

  const clearTimer = () => {
    if (promptTimer) {
      clearTimeout(promptTimer);
      promptTimer = null;
    }
  };

  return {
    push(chunk: Buffer) {
      clearTimer();
      buffer += chunk.toString('utf-8');
      let nlIndex = buffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        emitRawLine(line, true);
        nlIndex = buffer.indexOf('\n');
      }
      // If text remains without newline (e.g. an interactive input() prompt), flush after 80ms
      if (buffer.length > 0) {
        promptTimer = setTimeout(() => {
          if (buffer.length > 0) {
            const pending = buffer;
            buffer = '';
            emitRawLine(pending, false);
          }
        }, 80);
      }
    },
    flushAll() {
      clearTimer();
      if (buffer.length > 0) {
        const pending = buffer;
        buffer = '';
        emitRawLine(pending, false);
      }
    },
  };
}

function validateAndRedeemKeyForUser(
  uid: string,
  email: string,
  providedKeyCode?: string
): { keyId: string; keyCode: string; expiresAt: number } {
  const now = Date.now();

  if (providedKeyCode && providedKeyCode.trim()) {
    const cleanCode = providedKeyCode.trim().toUpperCase();
    const key = db
      .prepare('SELECT * FROM access_keys WHERE key_code = ?')
      .get(cleanCode) as
      | {
          id: string;
          key_code: string;
          duration_seconds: number;
          max_uses: number;
          uses_count: number;
          status: string;
          assigned_uid: string | null;
          expires_at: number | null;
        }
      | undefined;

    if (!key) {
      throw new Error('Invalid access key. Please check your key or purchase one via WhatsApp.');
    }
    if (key.status === 'REVOKED') {
      throw new Error('This access key has been revoked by an administrator.');
    }
    if (key.status === 'EXPIRED' || (key.expires_at && key.expires_at <= now)) {
      db.prepare("UPDATE access_keys SET status = 'EXPIRED' WHERE id = ? AND status = 'ACTIVE'").run(key.id);
      throw new Error('This access key has expired. Please enter a new valid access key.');
    }

    if (key.status === 'ACTIVE') {
      if (key.assigned_uid !== uid) {
        throw new Error('This access key is already bound to another user account.');
      }
      return {
        keyId: key.id,
        keyCode: key.key_code,
        expiresAt: key.expires_at!,
      };
    }

    if (key.status === 'UNUSED') {
      if (key.assigned_uid && key.assigned_uid !== uid) {
        throw new Error('This access key is assigned to a different user account.');
      }
      if (key.uses_count >= key.max_uses) {
        throw new Error('This access key has reached its maximum usage limit.');
      }
      const expiresAt = now + key.duration_seconds * 1000;
      db.prepare(
        `UPDATE access_keys
         SET status = 'ACTIVE', assigned_uid = ?, assigned_email = ?, activated_at = ?, expires_at = ?, uses_count = uses_count + 1
         WHERE id = ?`
      ).run(uid, email, now, expiresAt, key.id);

      writeAuditLog('USER', uid, 'KEY_ACTIVATED', key.key_code, `Activated for ${key.duration_seconds}s`);
      return { keyId: key.id, keyCode: key.key_code, expiresAt };
    }

    throw new Error('Access key is not valid for activation.');
  }

  // No key provided (e.g. Restart) -> require an already active unexpired key bound to this user
  const activeKey = db
    .prepare(
      `SELECT id, key_code, expires_at FROM access_keys
       WHERE assigned_uid = ? AND status = 'ACTIVE' AND expires_at > ?
       ORDER BY expires_at DESC LIMIT 1`
    )
    .get(uid, now) as { id: string; key_code: string; expires_at: number } | undefined;

  if (!activeKey) {
    throw new Error('No active unexpired access key found. Enter a valid access key to start.');
  }

  return {
    keyId: activeKey.id,
    keyCode: activeKey.key_code,
    expiresAt: activeKey.expires_at,
  };
}

export async function startUserBot(
  uid: string,
  email: string,
  providedKeyCode?: string
): Promise<UserRuntimeSnapshot> {
  if (activeWorkers.has(uid)) {
    throw new Error('Bot worker is already running or starting for your account.');
  }

  const activePkg = getActivePackageVersion();
  if (!activePkg) {
    throw new Error(
      'No bot ZIP package is active yet. An administrator must upload a ZIP package first.'
    );
  }
  if (activePkg.validation_status !== 'VALIDATED') {
    throw new Error('Active bot package could not be extracted.');
  }
  if (!activePkg.entry_point) {
    throw new Error('Active bot package has no entry file configured.');
  }

  if (!fs.existsSync(activePkg.extracted_path)) {
    throw new Error('Bot package files are missing on server. Please re-upload the ZIP in Admin.');
  }

  // Ensure Python runtime is ready BEFORE redeeming user access key
  const runtime = await ensurePythonRuntime();

  let effectivePkg = activePkg;
  const sitePackagesDir = getPackageSitePackagesDir(effectivePkg.id);
  const hasPreparedVenv =
    Boolean(effectivePkg.venv_path && fs.existsSync(path.join(effectivePkg.venv_path, 'bin', 'python')));
  const hasPreparedSitePackages = fs.existsSync(sitePackagesDir);

  if (!hasPreparedVenv && !hasPreparedSitePackages) {
    try {
      appendExecutionLog(uid, 'SYSTEM', `Preparing package dependencies for ${effectivePkg.original_filename}...`);
      effectivePkg = await testPackageCompatibility(effectivePkg.id, email);
    } catch {
      // Fall back to base runtime; runtime auto-healer will catch any missing modules
    }
  }

  const redeemed = validateAndRedeemKeyForUser(uid, email, providedKeyCode);
  const workspaceDir = syncUserWorkspace(uid, effectivePkg.extracted_path, effectivePkg.id);

  const now = Date.now();
  db.prepare(
    `INSERT INTO bot_processes (uid, package_version_id, key_id, pid, status, workspace_path, started_at, stopped_at, last_exit_code, updated_at)
     VALUES (?, ?, ?, NULL, 'STARTING', ?, ?, NULL, NULL, ?)
     ON CONFLICT(uid) DO UPDATE SET
       package_version_id = excluded.package_version_id,
       key_id = excluded.key_id,
       pid = NULL,
       status = 'STARTING',
       workspace_path = excluded.workspace_path,
       started_at = excluded.started_at,
       stopped_at = NULL,
       last_exit_code = NULL,
       updated_at = excluded.updated_at`
  ).run(uid, effectivePkg.id, redeemed.keyId, workspaceDir, now, now);

  appendExecutionLog(
    uid,
    'SYSTEM',
    `Starting ${effectivePkg.original_filename} (${effectivePkg.version_label}) using key ${redeemed.keyCode}...`
  );
  pushSnapshot(uid);

  const attemptedMissingModules = new Set<string>();
  let autoHealAttempts = 0;

  const launchWorkerAttempt = () => {
    const freshPkg = getActivePackageVersion() ?? effectivePkg;
    const latestSitePkg = getPackageSitePackagesDir(freshPkg.id);
    const pythonBin =
      freshPkg.venv_path && fs.existsSync(path.join(freshPkg.venv_path, 'bin', 'python'))
        ? path.join(freshPkg.venv_path, 'bin', 'python')
        : runtime.pythonBin;

    const pythonDir = path.dirname(pythonBin);
    const basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
    const pythonPathParts = [workspaceDir];
    if (fs.existsSync(latestSitePkg)) {
      pythonPathParts.unshift(latestSitePkg);
    }
    if (process.env.PYTHONPATH) {
      pythonPathParts.push(process.env.PYTHONPATH);
    }

    const sanitizedEnv: NodeJS.ProcessEnv = {
      PATH: pythonDir && pythonDir !== '.' ? `${pythonDir}:${basePath}` : basePath,
      HOME: workspaceDir,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      FORCE_COLOR: '1',
      COLUMNS: '80',
      LINES: '30',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONPATH: pythonPathParts.join(path.delimiter),
      ABIT_GUILD_UID: uid,
      ABIT_PACKAGE_VERSION: freshPkg.version_label,
    };

    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'REQUESTS_CA_BUNDLE',
      'CURL_CA_BUNDLE',
    ]) {
      if (process.env[key]) sanitizedEnv[key] = process.env[key];
    }

    const child = spawn(pythonBin, ['-u', '-c', PTY_RUNNER_SCRIPT, freshPkg.entry_point!, process.execPath], {
      cwd: workspaceDir,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizedEnv,
    });

    const workerHandle: ActiveWorker = {
      proc: child,
      uid,
      versionId: freshPkg.id,
      keyId: redeemed.keyId,
      startedAt: Date.now(),
      stopping: false,
    };
    activeWorkers.set(uid, workerHandle);

    const stdoutEmitter = createStreamLineEmitter(uid, 'STDOUT');
    const stderrEmitter = createStreamLineEmitter(uid, 'STDERR');
    let spawnErrored = false;
    let recentOutput = '';

    child.on('spawn', () => {
      const pid = child.pid ?? null;
      db.prepare("UPDATE bot_processes SET pid = ?, status = 'RUNNING', updated_at = ? WHERE uid = ?").run(
        pid,
        Date.now(),
        uid
      );
      appendExecutionLog(uid, 'SYSTEM', `Worker process confirmed RUNNING in background (PID ${pid}).`);
      pushSnapshot(uid);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (recentOutput.length < 8000) recentOutput += chunk.toString('utf-8');
      stdoutEmitter.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (recentOutput.length < 8000) recentOutput += chunk.toString('utf-8');
      stderrEmitter.push(chunk);
    });

    child.on('error', (err) => {
      spawnErrored = true;
      stdoutEmitter.flushAll();
      stderrEmitter.flushAll();
      activeWorkers.delete(uid);
      db.prepare(
        "UPDATE bot_processes SET pid = NULL, status = 'ERROR', stopped_at = ?, updated_at = ? WHERE uid = ?"
      ).run(Date.now(), Date.now(), uid);
      appendExecutionLog(uid, 'ERROR', `Worker spawn error: ${err.message}`);
      pushSnapshot(uid);
    });

    child.on('close', async (code, signal) => {
      stdoutEmitter.flushAll();
      stderrEmitter.flushAll();
      const handle = activeWorkers.get(uid);
      const wasManualStop = handle?.stopping ?? false;
      activeWorkers.delete(uid);

      const row = db.prepare('SELECT status FROM bot_processes WHERE uid = ?').get(uid) as
        | { status: string }
        | undefined;

      // Auto-heal missing Python module on startup failure
      const missingMatch = recentOutput.match(/(?:ModuleNotFoundError|ImportError):\s*No module named ['"]?([a-zA-Z0-9_.\-]+)['"]?/);
      const missingMod = missingMatch?.[1]?.split('.')[0];
      if (
        !wasManualStop &&
        !spawnErrored &&
        row?.status !== 'EXPIRED' &&
        code !== 0 &&
        missingMod &&
        autoHealAttempts < 4 &&
        !attemptedMissingModules.has(missingMod)
      ) {
        attemptedMissingModules.add(missingMod);
        autoHealAttempts++;
        const pypiPkg = mapPythonModuleToPyPI(missingMod);
        appendExecutionLog(
          uid,
          'SYSTEM',
          `Auto-installing missing Python package "${pypiPkg}" (${autoHealAttempts}/4) and relaunching...`
        );
        db.prepare("UPDATE bot_processes SET pid = NULL, status = 'STARTING', updated_at = ? WHERE uid = ?").run(
          Date.now(),
          uid
        );
        pushSnapshot(uid);
        try {
          const installRes = await installPythonPackagesForVersion(
            freshPkg.id,
            freshPkg.extracted_path,
            [pypiPkg],
            null
          );
          if (installRes.venvPath) {
            db.prepare('UPDATE package_versions SET venv_path = ? WHERE id = ?').run(
              installRes.venvPath,
              freshPkg.id
            );
          }
          launchWorkerAttempt();
          return;
        } catch {
          // Fall through to stopped state if auto-install fails
        }
      }

      const nextStatus = spawnErrored
        ? 'ERROR'
        : row?.status === 'EXPIRED'
        ? 'EXPIRED'
        : 'STOPPED';

      db.prepare(
        'UPDATE bot_processes SET pid = NULL, status = ?, stopped_at = ?, last_exit_code = ?, updated_at = ? WHERE uid = ?'
      ).run(nextStatus, Date.now(), code ?? null, Date.now(), uid);

      if (nextStatus === 'EXPIRED') {
        appendExecutionLog(uid, 'SYSTEM', 'Worker process terminated due to key expiration.');
      } else if (wasManualStop) {
        appendExecutionLog(uid, 'SYSTEM', `Worker process stopped cleanly (signal: ${signal ?? 'SIGTERM'}, exit: ${code ?? 0}).`);
      } else if (!spawnErrored) {
        appendExecutionLog(uid, 'SYSTEM', `Worker process exited (code: ${code ?? 'null'}, signal: ${signal ?? 'none'}).`);
      }
      pushSnapshot(uid);
    });
  };

  launchWorkerAttempt();

  writeAuditLog('USER', uid, 'BOT_START', effectivePkg.id, `Started worker with key ${redeemed.keyCode}`);
  return getUserRuntimeSnapshot(uid);
}

export function expireActiveKeysForUser(uid: string, reason: string): void {
  const now = Date.now();
  const activeKeys = db
    .prepare("SELECT id, key_code FROM access_keys WHERE assigned_uid = ? AND status = 'ACTIVE'")
    .all(uid) as Array<{ id: string; key_code: string }>;

  for (const key of activeKeys) {
    db.prepare("UPDATE access_keys SET status = 'EXPIRED', expires_at = ? WHERE id = ?").run(now, key.id);
    writeAuditLog('USER', uid, 'KEY_EXPIRED_BY_STOP', key.key_code, reason);
  }
}

export async function stopWorkersForPackage(versionId: string): Promise<void> {
  const targets = Array.from(activeWorkers.values()).filter((w) => w.versionId === versionId);
  for (const worker of targets) {
    await stopUserBot(worker.uid, 'STOPPED', 'Active bot package was removed by administrator.');
  }
}

export async function stopUserBot(
  uid: string,
  targetStatus: 'STOPPED' | 'EXPIRED' = 'STOPPED',
  reason = 'Stop requested by operator',
  expireKey = false
): Promise<UserRuntimeSnapshot> {
  const worker = activeWorkers.get(uid);
  const now = Date.now();

  if (expireKey) {
    expireActiveKeysForUser(uid, reason);
  }

  if (!worker) {
    db.prepare(
      'UPDATE bot_processes SET pid = NULL, status = ?, stopped_at = ?, updated_at = ? WHERE uid = ?'
    ).run(targetStatus, now, now, uid);
    pushSnapshot(uid);
    return getUserRuntimeSnapshot(uid);
  }

  worker.stopping = true;
  db.prepare(
    `UPDATE bot_processes SET status = ?, updated_at = ? WHERE uid = ?`
  ).run(targetStatus === 'EXPIRED' ? 'EXPIRED' : 'STOPPING', now, uid);
  appendExecutionLog(uid, 'SYSTEM', reason);
  pushSnapshot(uid);

  await new Promise<void>((resolve) => {
    let resolved = false;
    const finish = () => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
    };

    worker.proc.once('close', finish);
    try {
      worker.proc.kill('SIGTERM');
    } catch {
      finish();
    }

    setTimeout(() => {
      if (!resolved) {
        try {
          worker.proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }
    }, 3000);
  });

  writeAuditLog('USER', uid, targetStatus === 'EXPIRED' ? 'BOT_EXPIRED' : 'BOT_STOP', worker.versionId, reason);
  return getUserRuntimeSnapshot(uid);
}

export async function restartUserBot(uid: string, email: string): Promise<UserRuntimeSnapshot> {
  // Verify unexpired key BEFORE stopping so admin restart preserves duration
  validateAndRedeemKeyForUser(uid, email);

  appendExecutionLog(uid, 'SYSTEM', 'Restarting bot worker...');
  if (activeWorkers.has(uid)) {
    await stopUserBot(uid, 'STOPPED', 'Stopping current worker for restart...');
  }

  return startUserBot(uid, email);
}

export async function handleUserConsoleCommand(
  uid: string,
  email: string,
  rawInput: string
): Promise<{ cleared?: boolean; state: UserRuntimeSnapshot }> {
  const input = rawInput.replace(/[\r\n]+/g, ' ').trim();
  if (!input) {
    return { state: getUserRuntimeSnapshot(uid) };
  }
  if (input.length > 500) {
    throw new Error('Command exceeds 500 character limit.');
  }

  const worker = activeWorkers.get(uid);
  const lower = input.toLowerCase();

  // Explicit slash-prefixed control commands work both offline and online
  if (lower === 'clear' || lower === '/clear') {
    db.prepare('DELETE FROM execution_logs WHERE uid = ?').run(uid);
    return { cleared: true, state: getUserRuntimeSnapshot(uid) };
  }

  if (lower === '/stop' || (!worker && lower === 'stop')) {
    const state = await stopUserBot(uid, 'EXPIRED', `Stop requested via console by ${email}`, Boolean(worker));
    return { state };
  }

  if (lower === '/restart' || (!worker && lower === 'restart')) {
    const state = await stopUserBot(uid, 'EXPIRED', `Restart requested via console by ${email}`, Boolean(worker));
    return { state };
  }

  if (lower === '/start' || (!worker && lower === 'start')) {
    const state = await startUserBot(uid, email);
    return { state };
  }

  // If bot worker is currently running, pipe input directly to bot stdin (no shell!)
  if (worker && worker.proc.stdin && !worker.proc.stdin.destroyed) {
    appendExecutionLog(uid, 'INFO', `> ${input}`);
    worker.proc.stdin.write(`${input}\n`);
    return { state: getUserRuntimeSnapshot(uid) };
  }

  // Otherwise handle safe allowlisted Termux-style status/info commands (zero shell access)
  appendExecutionLog(uid, 'INFO', `$ ${input}`);

  if (lower === 'help' || lower === '/help') {
    appendExecutionLog(
      uid,
      'SYSTEM',
      'Console Commands: start | stop | restart | status | ls | clear | help. When bot is RUNNING, any text sent goes straight to the bot input.'
    );
  } else if (lower === 'status' || lower === '/status') {
    const snap = getUserRuntimeSnapshot(uid);
    appendExecutionLog(
      uid,
      'SYSTEM',
      `Status: ${snap.botStatus} | PID: ${snap.pid ?? 'none'} | Package: ${snap.activePackage ? `${snap.activePackage.filename} (${snap.activePackage.versionLabel})` : 'none'} | Key: ${snap.accessKey?.status || 'NONE'} (${snap.accessKey?.remainingSeconds || 0}s left)`
    );
  } else if (lower === 'ls' || lower === 'dir') {
    const safeUid = uid.replace(/[^a-zA-Z0-9_\-]/g, '_');
    const workspaceDir = path.join(WORKSPACES_DIR, safeUid);
    if (!fs.existsSync(workspaceDir)) {
      appendExecutionLog(uid, 'SYSTEM', 'Workspace not initialized yet. Tap START to deploy active bot.');
    } else {
      const files = fs.readdirSync(workspaceDir).sort();
      appendExecutionLog(uid, 'SYSTEM', files.length ? files.join('  ') : '(empty workspace)');
    }
  } else {
    appendExecutionLog(
      uid,
      'SYSTEM',
      `Bot is STOPPED. Tap START (or type "start" with an active key) to launch the bot, or type "help".`
    );
  }

  return { state: getUserRuntimeSnapshot(uid) };
}

export function startExpirationScheduler(): void {
  if (expirationTimer) return;
  expirationTimer = setInterval(() => {
    const now = Date.now();
    const expiredKeys = db
      .prepare(
        "SELECT id, key_code, assigned_uid FROM access_keys WHERE status = 'ACTIVE' AND expires_at IS NOT NULL AND expires_at <= ?"
      )
      .all(now) as Array<{ id: string; key_code: string; assigned_uid: string | null }>;

    for (const key of expiredKeys) {
      db.prepare("UPDATE access_keys SET status = 'EXPIRED' WHERE id = ?").run(key.id);
      writeAuditLog('SYSTEM', 'scheduler', 'KEY_EXPIRED', key.key_code, `Expired key for ${key.assigned_uid ?? 'unassigned'}`);
      if (key.assigned_uid) {
        void stopUserBot(
          key.assigned_uid,
          'EXPIRED',
          `Access key ${key.key_code} expired on server. Bot stopped automatically.`
        );
        pushSnapshot(key.assigned_uid);
      }
    }
  }, 1000);
}

export function recoverProcessesOnBoot(): void {
  const stale = db
    .prepare("SELECT uid, pid FROM bot_processes WHERE status IN ('STARTING', 'RUNNING', 'STOPPING')")
    .all() as Array<{ uid: string; pid: number | null }>;

  const now = Date.now();
  for (const proc of stale) {
    let alive = false;
    if (proc.pid) {
      try {
        process.kill(proc.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (!alive) {
      db.prepare(
        "UPDATE bot_processes SET pid = NULL, status = 'STOPPED', stopped_at = ?, updated_at = ? WHERE uid = ?"
      ).run(now, now, proc.uid);
      appendExecutionLog(
        proc.uid,
        'SYSTEM',
        'Server restarted — previous worker process is no longer active. Ready to start or restart.'
      );
    }
  }
}

export function attachWebSocketServer(httpServer: HttpServer): void {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', async (ws, req) => {
    try {
      const url = new URL(req.url || '/ws', 'http://localhost');
      const idToken = url.searchParams.get('token');
      const adminToken = url.searchParams.get('adminToken');
      const targetUid = url.searchParams.get('targetUid');

      if (adminToken) {
        const admin = verifyAdminToken(adminToken);
        if (!admin) {
          ws.close(4001, 'Invalid admin token');
          return;
        }
        adminWatchSockets.set(ws, targetUid || null);
        if (targetUid) {
          const logs = db
            .prepare('SELECT id, uid, level, message, created_at as createdAt FROM execution_logs WHERE uid = ? ORDER BY id DESC LIMIT 120')
            .all(targetUid)
            .reverse();
          ws.send(JSON.stringify({ type: 'history', logs }));
          ws.send(JSON.stringify({ type: 'state', state: getUserRuntimeSnapshot(targetUid) }));
        }
        ws.on('close', () => {
          adminWatchSockets.delete(ws);
        });
        return;
      }

      const cookieToken = extractUserCookie(req as unknown as import('express').Request);
      const authToken = idToken || cookieToken;
      if (!authToken) {
        ws.close(4001, 'Missing authentication token');
        return;
      }

      const authUser = await verifyAnyUserToken(authToken);
      const uid = authUser.uid;

      let set = userSockets.get(uid);
      if (!set) {
        set = new Set();
        userSockets.set(uid, set);
      }
      set.add(ws);

      const logs = db
        .prepare('SELECT id, uid, level, message, created_at as createdAt FROM execution_logs WHERE uid = ? ORDER BY id DESC LIMIT 250')
        .all(uid)
        .reverse();

      ws.send(JSON.stringify({ type: 'history', logs }));
      ws.send(JSON.stringify({ type: 'state', state: getUserRuntimeSnapshot(uid) }));

      const sessionId = `ws_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      db.prepare(
        'INSERT INTO user_sessions (id, uid, ip_address, user_agent, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(sessionId, uid, req.socket.remoteAddress || null, req.headers['user-agent'] || null, Date.now(), Date.now());

      ws.on('close', () => {
        const currentSet = userSockets.get(uid);
        if (currentSet) {
          currentSet.delete(ws);
          if (currentSet.size === 0) userSockets.delete(uid);
        }
      });
    } catch {
      ws.close(4003, 'Authentication failed');
    }
  });
}

export function shutdownAllWorkers(): void {
  for (const worker of activeWorkers.values()) {
    try {
      worker.stopping = true;
      worker.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}
