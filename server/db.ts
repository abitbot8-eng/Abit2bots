import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'abit_guild_bots.db');
export const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export function initDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      display_name TEXT NOT NULL,
      photo_url TEXT,
      provider TEXT NOT NULL DEFAULT 'google',
      password_hash TEXT,
      password_salt TEXT,
      reset_code_hash TEXT,
      reset_expires_at INTEGER,
      is_banned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS access_keys (
      id TEXT PRIMARY KEY,
      key_code TEXT NOT NULL UNIQUE,
      duration_seconds INTEGER NOT NULL,
      duration_label TEXT NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 1,
      uses_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'UNUSED',
      assigned_uid TEXT,
      assigned_email TEXT,
      activated_at INTEGER,
      expires_at INTEGER,
      revoked_at INTEGER,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_packages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      active_version_id TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS package_versions (
      id TEXT PRIMARY KEY,
      package_id TEXT NOT NULL,
      version_label TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      storage_zip_path TEXT NOT NULL,
      extracted_path TEXT NOT NULL,
      venv_path TEXT,
      entry_point TEXT,
      requirements_file TEXT,
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      file_tree_json TEXT NOT NULL DEFAULT '[]',
      validation_status TEXT NOT NULL DEFAULT 'PENDING',
      compatibility_status TEXT NOT NULL DEFAULT 'UNTESTED',
      validation_report TEXT NOT NULL DEFAULT '',
      last_tested_at INTEGER,
      is_active INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (package_id) REFERENCES bot_packages(id)
    );

    CREATE TABLE IF NOT EXISTS bot_processes (
      uid TEXT PRIMARY KEY,
      package_version_id TEXT,
      key_id TEXT,
      pid INTEGER,
      status TEXT NOT NULL DEFAULT 'STOPPED',
      workspace_path TEXT,
      started_at INTEGER,
      stopped_at INTEGER,
      last_exit_code INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_execution_logs_uid_time ON execution_logs(uid, id DESC);

    CREATE TABLE IF NOT EXISTS upload_history (
      id TEXT PRIMARY KEY,
      version_id TEXT,
      filename TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      details TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      details TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map(
    (c) => c.name
  );
  const missingCols: Array<[string, string]> = [
    ['password_hash', 'TEXT'],
    ['password_salt', 'TEXT'],
    ['reset_code_hash', 'TEXT'],
    ['reset_expires_at', 'INTEGER'],
  ];
  for (const [col, def] of missingCols) {
    if (!userCols.includes(col)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
    }
  }

  const existingPkg = db.prepare('SELECT id FROM bot_packages WHERE id = ?').get('primary');
  if (!existingPkg) {
    db.prepare(
      'INSERT INTO bot_packages (id, name, active_version_id, updated_at) VALUES (?, ?, NULL, ?)'
    ).run('primary', 'ABIT Guild Bot Package', Date.now());
  }
}

export function writeAuditLog(
  actorType: 'USER' | 'ADMIN' | 'SYSTEM',
  actorId: string,
  action: string,
  target: string | null,
  details: string
): void {
  db.prepare(
    'INSERT INTO audit_logs (actor_type, actor_id, action, target, details, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(actorType, actorId, action, target, details, Date.now());
}
