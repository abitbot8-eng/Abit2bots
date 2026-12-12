export type BotStatus = 'STOPPED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'EXPIRED' | 'ERROR';

export interface AppUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string | null;
  provider: 'google' | 'password';
  getToken: () => Promise<string>;
}

export interface LogEntry {
  id: number;
  uid: string;
  level: 'INFO' | 'STDOUT' | 'STDERR' | 'SYSTEM' | 'ERROR';
  message: string;
  createdAt: number;
}

export interface UserRuntimeSnapshot {
  botStatus: BotStatus;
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

export interface AdminKeyRecord {
  id: string;
  key_code: string;
  duration_seconds: number;
  duration_label: string;
  max_uses: number;
  uses_count: number;
  status: 'UNUSED' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  assigned_uid: string | null;
  assigned_email: string | null;
  activated_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_by: string;
  created_at: number;
}

export interface AdminUserRecord {
  uid: string;
  email: string;
  display_name: string;
  photo_url: string | null;
  provider: string;
  is_banned: number;
  created_at: number;
  last_seen_at: number;
  bot_status: string | null;
  bot_pid: number | null;
}

export interface AdminProcessRecord {
  uid: string;
  package_version_id: string | null;
  key_id: string | null;
  pid: number | null;
  status: string;
  started_at: number | null;
  stopped_at: number | null;
  updated_at: number;
  email: string | null;
  display_name: string | null;
  version_label: string | null;
  key_code: string | null;
  expires_at: number | null;
}

export interface PackageVersionRecord {
  id: string;
  package_id: string;
  version_label: string;
  original_filename: string;
  file_size: number;
  sha256: string;
  entry_point: string | null;
  requirements_file: string | null;
  dependencies_json: string;
  file_tree_json: string;
  validation_status: 'PENDING' | 'VALIDATED' | 'FAILED';
  compatibility_status: 'UNTESTED' | 'COMPATIBLE' | 'INCOMPATIBLE';
  validation_report: string;
  last_tested_at: number | null;
  is_active: number;
  uploaded_by: string;
  created_at: number;
}

export interface UploadHistoryRecord {
  id: string;
  version_id: string | null;
  filename: string;
  file_size: number;
  sha256: string;
  action: string;
  status: string;
  details: string;
  actor: string;
  created_at: number;
}

export interface AuditLogRecord {
  id: number;
  actor_type: string;
  actor_id: string;
  action: string;
  target: string | null;
  details: string;
  created_at: number;
}

declare global {
  interface Window {
    AbitAndroidBridge?: {
      isAndroidApp: () => boolean;
      hasOverlayPermission: () => boolean;
      requestOverlayPermission: () => void;
      minimizeToWheel: () => void;
      hideWheelOverlay: () => void;
      startGoogleSignIn?: (target: 'user' | 'admin') => void;
      saveSessionToken?: (token: string) => void;
      getSessionToken?: () => string;
      clearSessionToken?: () => void;
    };
    __abitApkGoogleAuth?: (
      accessToken: string,
      idToken: string,
      target: string,
      errorMessage: string,
      sessionToken?: string
    ) => void;
    __abitPendingApkAuth?: [string, string, string, string, string];
  }
}

