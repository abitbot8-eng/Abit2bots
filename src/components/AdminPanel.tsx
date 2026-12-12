import React, { useEffect, useRef, useState } from 'react';
import {
  Shield,
  KeyRound,
  Users,
  Activity,
  Package,
  FileText,
  Upload,
  CheckCircle2,
  XCircle,
  RotateCcw,
  Square,
  RotateCw,
  Ban,
  Terminal as TerminalIcon,
  Lock,
  LogOut,
  Copy,
  Check,
  RefreshCw,
  AlertCircle,
  Play,
  ExternalLink,
  Settings,
  Trash2,
} from 'lucide-react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  auth,
  extractFirebaseEmail,
  getRedirectResult,
  googleProvider,
  signInWithPopup,
  signInWithRedirect,
} from '../firebase';
import type {
  AdminKeyRecord,
  AdminProcessRecord,
  AdminUserRecord,
  AuditLogRecord,
  LogEntry,
  PackageVersionRecord,
  UploadHistoryRecord,
} from '../types';

interface AdminPanelProps {
  onBackToUser: () => void;
}

type AdminTab = 'packages' | 'keys' | 'processes' | 'users' | 'logs';

const OWNER_ADMIN_EMAIL = 'abitbot8@gmail.com';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

export const AdminPanel: React.FC<AdminPanelProps> = ({ onBackToUser }) => {
  // Admin token stored strictly in React state (never localStorage or HTML)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminUsername, setAdminUsername] = useState<string>('');
  const [mustChangePassword, setMustChangePassword] = useState(false);

  const [setupRequired, setSetupRequired] = useState(false);
  const [statusLoading, setStatusLoading] = useState(true);
  const [autoGoogleChecking, setAutoGoogleChecking] = useState(true);

  // Login / First-run setup form state
  const [loginUser, setLoginUser] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [confirmSetupPass, setConfirmSetupPass] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showGoogleFallback, setShowGoogleFallback] = useState(false);

  // Admin Credentials update drawer
  const [showCredsModal, setShowCredsModal] = useState(false);
  const [credUsername, setCredUsername] = useState('');
  const [credPassword, setCredPassword] = useState('');
  const [curPass, setCurPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [passNotice, setPassNotice] = useState<string | null>(null);

  // Dashboard data
  const [tab, setTab] = useState<AdminTab>('packages');
  const [keys, setKeys] = useState<AdminKeyRecord[]>([]);
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [processes, setProcesses] = useState<AdminProcessRecord[]>([]);
  const [versions, setVersions] = useState<PackageVersionRecord[]>([]);
  const [activePackage, setActivePackage] = useState<PackageVersionRecord | null>(null);
  const [uploadHistory, setUploadHistory] = useState<UploadHistoryRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelSuccess, setPanelSuccess] = useState<string | null>(null);

  // Key generator state
  const [durationPreset, setDurationPreset] = useState<'1h' | '3h' | '6h' | '12h' | '24h' | 'custom'>('1h');
  const [customMinutes, setCustomMinutes] = useState('60');
  const [keyQuantity, setKeyQuantity] = useState('1');
  const [keyMaxUses, setKeyMaxUses] = useState('1');
  const [assignedEmail, setAssignedEmail] = useState('');
  const [generatingKeys, setGeneratingKeys] = useState(false);
  const [newlyGeneratedKeys, setNewlyGeneratedKeys] = useState<
    Array<{ id: string; keyCode: string; durationLabel: string }>
  >([]);
  const [keyFilter, setKeyFilter] = useState<'ALL' | 'UNUSED' | 'ACTIVE' | 'EXPIRED' | 'REVOKED'>('ALL');
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);

  // Direct ZIP Upload state (zero manual version fields)
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploading, setUploading] = useState(false);
  const [uploadingFilename, setUploadingFilename] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [testingVersionId, setTestingVersionId] = useState<string | null>(null);
  const [entryOverrideByVersion, setEntryOverrideByVersion] = useState<Record<string, string>>({});
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  // Live process log viewer
  const [inspectedUid, setInspectedUid] = useState<string | null>(null);
  const [inspectedLogs, setInspectedLogs] = useState<LogEntry[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const autoTriedRef = useRef(false);

  const verifyGoogleUserAsOwner = async (fbUser: NonNullable<typeof auth.currentUser>) => {
    const idToken = await fbUser.getIdToken(true);
    const apiRes = await fetch('/api/admin/login-google', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${idToken}`,
      },
    });
    const data = await apiRes.json();
    if (!apiRes.ok) {
      throw new Error(data.error || 'Google owner verification failed');
    }
    sessionStorage.removeItem('abit_admin_logged_out');
    setAdminToken(data.token);
    setAdminUsername(data.admin.username);
    setMustChangePassword(false);
  };

  useEffect(() => {
    let active = true;
    const initAdminAuth = async () => {
      // 1. First restore saved persistent HttpOnly admin session cookie (survives reload & view switches)
      try {
        const sessRes = await fetch('/api/admin/session', { credentials: 'include' });
        if (sessRes.ok) {
          const sessData = await sessRes.json();
          if (active && sessData.authenticated && sessData.token && sessData.admin) {
            setAdminToken(sessData.token);
            setAdminUsername(sessData.admin.username);
            setMustChangePassword(Boolean(sessData.admin.mustChangePassword));
            setAutoGoogleChecking(false);
            setStatusLoading(false);
            return;
          }
        }
      } catch {
        // Ignore session check error and proceed
      }

      try {
        const res = await fetch('/api/admin/status');
        const data = (await res.json()) as { setupRequired: boolean };
        if (active) setSetupRequired(Boolean(data.setupRequired));
      } catch {
        if (active) setAuthError('Unable to reach admin status endpoint.');
      } finally {
        if (active) setStatusLoading(false);
      }

      try {
        await auth.authStateReady().catch(() => null);
        const redirectRes = await getRedirectResult(auth).catch(() => null);
        const current = redirectRes?.user || auth.currentUser;
        const loggedOutManually = sessionStorage.getItem('abit_admin_logged_out') === '1';
        if (active && current && !autoTriedRef.current && (!loggedOutManually || Boolean(redirectRes?.user))) {
          const email = extractFirebaseEmail(current).toLowerCase();
          if (email === OWNER_ADMIN_EMAIL) {
            autoTriedRef.current = true;
            await verifyGoogleUserAsOwner(current);
          }
        }
      } catch (err) {
        if (active) {
          setAuthError(err instanceof Error ? err.message : 'Owner Google verification failed.');
        }
      } finally {
        if (active) setAutoGoogleChecking(false);
      }
    };

    void initAdminAuth();

    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      if (!active || !fbUser) return;
      const loggedOutManually = sessionStorage.getItem('abit_admin_logged_out') === '1';
      if (loggedOutManually) return;
      const email = extractFirebaseEmail(fbUser).toLowerCase();
      if (email === OWNER_ADMIN_EMAIL && !autoTriedRef.current) {
        autoTriedRef.current = true;
        void verifyGoogleUserAsOwner(fbUser).catch((err) => {
          if (active) {
            setAuthError(err instanceof Error ? err.message : 'Owner Google verification failed.');
          }
        });
      }
    });

    return () => {
      active = false;
      unsubAuth();
    };
  }, []);

  const loadOverview = async (tokenOverride?: string) => {
    const tok = tokenOverride || adminToken;
    if (!tok) return;
    try {
      const res = await fetch('/api/admin/overview', {
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${tok}`,
        },
      });
      if (res.status === 401) {
        setAdminToken(null);
        return;
      }
      const data = await res.json();
      setKeys(data.keys || []);
      setUsers(data.users || []);
      setProcesses(data.processes || []);
      setVersions(data.versions || []);
      setActivePackage(data.activePackage || null);
      setUploadHistory(data.uploadHistory || []);
      setAuditLogs(data.auditLogs || []);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to refresh overview.');
    }
  };

  useEffect(() => {
    if (!adminToken) return;
    void loadOverview();
    const timer = window.setInterval(() => {
      void loadOverview();
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminToken]);

  // WebSocket live log viewer when inspecting a process
  useEffect(() => {
    if (!adminToken || !inspectedUid) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${protocol}//${window.location.host}/ws?adminToken=${encodeURIComponent(adminToken)}&targetUid=${encodeURIComponent(inspectedUid)}`
    );
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as
          | { type: 'history'; logs: LogEntry[] }
          | { type: 'log'; entry: LogEntry };
        if (msg.type === 'history') {
          setInspectedLogs(msg.logs || []);
        } else if (msg.type === 'log') {
          setInspectedLogs((prev) => [...prev.slice(-200), msg.entry]);
        }
      } catch {
        // ignore
      }
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [adminToken, inspectedUid]);

  const handleFirstSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (loginPass !== confirmSetupPass) {
      setAuthError('Passwords do not match.');
      return;
    }
    setAuthBusy(true);
    try {
      const res = await fetch('/api/admin/setup', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ username: loginUser.trim(), password: loginPass }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Setup failed');
      sessionStorage.removeItem('abit_admin_logged_out');
      setAdminToken(data.token);
      setAdminUsername(data.admin.username);
      setMustChangePassword(false);
      setSetupRequired(false);
      setLoginPass('');
      setConfirmSetupPass('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Admin setup failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ username: loginUser.trim(), password: loginPass }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Login failed');
      sessionStorage.removeItem('abit_admin_logged_out');
      setAdminToken(data.token);
      setAdminUsername(data.admin.username);
      setMustChangePassword(Boolean(data.admin.mustChangePassword));
      setCurPass(loginPass);
      setLoginPass('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleOwnerGoogleLogin = async () => {
    setAuthError(null);
    setShowGoogleFallback(false);
    setAuthBusy(true);
    try {
      const current = auth.currentUser;
      const currentEmail = current ? extractFirebaseEmail(current).toLowerCase() : '';
      let targetUser = currentEmail === OWNER_ADMIN_EMAIL ? current : null;

      if (!targetUser) {
        if (window.AbitAndroidBridge?.startGoogleSignIn) {
          sessionStorage.removeItem('abit_admin_logged_out');
          autoTriedRef.current = false;
          window.AbitAndroidBridge.startGoogleSignIn('admin');
          return;
        }
        try {
          const res = await signInWithPopup(auth, googleProvider);
          targetUser = res.user;
        } catch (popupErr) {
          const code = (popupErr as { code?: string })?.code || '';
          const inIframe = window.self !== window.top;
          if (
            !inIframe &&
            (code === 'auth/popup-blocked' ||
              code === 'auth/network-request-failed' ||
              code === 'auth/operation-not-supported-in-this-environment')
          ) {
            sessionStorage.removeItem('abit_admin_logged_out');
            await signInWithRedirect(auth, googleProvider);
            return;
          }
          throw popupErr;
        }
      }
      await verifyGoogleUserAsOwner(targetUser);
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/network-request-failed' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        setShowGoogleFallback(true);
        setAuthError('Google login window interrupted. Tap Redirect Login or Open in New Tab.');
      } else {
        setAuthError(err instanceof Error ? err.message : 'Owner Google sign-in failed');
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAdminLogout = async () => {
    sessionStorage.setItem('abit_admin_logged_out', '1');
    try {
      await fetch('/api/admin/logout', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
    } catch {
      // ignore network error
    }
    setAdminToken(null);
  };

  const handleOwnerGoogleRedirect = async () => {
    setAuthError(null);
    setAuthBusy(true);
    try {
      await signInWithRedirect(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google redirect failed');
      setAuthBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setPanelError(null);
    setPassNotice(null);
    try {
      const res = await fetch('/api/admin/change-password', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ currentPassword: curPass, newPassword: newPass }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Password change failed');
      setMustChangePassword(false);
      setCurPass('');
      setNewPass('');
      setPassNotice('Administrator password updated securely.');
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Password change failed');
    }
  };

  const handleSaveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch('/api/admin/credentials', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ username: credUsername.trim(), password: credPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update admin credentials');
      setPanelSuccess(`Username "${data.username}" and login key updated.`);
      setCredPassword('');
      setShowCredsModal(false);
      setMustChangePassword(false);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to update credentials');
    }
  };

  const handleGenerateKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || generatingKeys) return;
    setPanelError(null);
    setPanelSuccess(null);
    setGeneratingKeys(true);

    const presetSecondsMap: Record<string, number> = {
      '1h': 3600,
      '3h': 3 * 3600,
      '6h': 6 * 3600,
      '12h': 12 * 3600,
      '24h': 24 * 3600,
    };

    const safeMinutes = Math.max(1, Math.floor(Number(customMinutes) || 60));
    const durationSeconds =
      durationPreset === 'custom' ? safeMinutes * 60 : presetSecondsMap[durationPreset];

    const durationLabel =
      durationPreset === 'custom' ? `${safeMinutes}m` : durationPreset.toUpperCase();

    try {
      const res = await fetch('/api/admin/keys/generate', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          durationSeconds,
          durationLabel,
          quantity: Math.min(25, Math.max(1, Math.floor(Number(keyQuantity) || 1))),
          maxUses: Math.min(100, Math.max(1, Math.floor(Number(keyMaxUses) || 1))),
          assignedEmail: assignedEmail.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to generate keys');
      const created = (data.keys || []) as Array<{ id: string; keyCode: string; durationLabel: string }>;
      const fullCreated = (data.fullKeys || []) as AdminKeyRecord[];
      setNewlyGeneratedKeys(created);
      if (fullCreated.length > 0) {
        setKeys((prev) => [...fullCreated, ...prev]);
      }
      setKeyFilter('ALL');
      setAssignedEmail('');
      setPanelSuccess(`Generated ${created.length} key(s) ready to copy.`);
      setGeneratingKeys(false);
      void loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Key generation failed');
      setGeneratingKeys(false);
    }
  };

  const handleRevokeKey = async (keyId: string) => {
    if (!adminToken) return;
    setPanelError(null);
    try {
      const res = await fetch(`/api/admin/keys/${encodeURIComponent(keyId)}/revoke`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Revoke failed');
      setPanelSuccess('Access key revoked and active process terminated.');
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Revoke failed');
    }
  };

  const handleDeleteKey = async (keyId: string, keyCode: string) => {
    if (!adminToken) return;
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch(`/api/admin/keys/${encodeURIComponent(keyId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete key failed');
      setPanelSuccess(`Deleted key ${keyCode}.`);
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Delete key failed');
    }
  };

  const handleToggleBan = async (uid: string, currentBanned: number) => {
    if (!adminToken) return;
    setPanelError(null);
    const res = await fetch(`/api/admin/users/${encodeURIComponent(uid)}/ban`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ banned: currentBanned === 0 }),
    });
    if (res.ok) {
      setPanelSuccess(currentBanned === 0 ? 'User banned.' : 'User unbanned.');
    }
    await loadOverview();
  };

  const handleDeleteUser = async (uid: string, email: string) => {
    if (!adminToken) return;
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(uid)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to delete user');
      setPanelSuccess(`Removed user ${email}.`);
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to delete user');
    }
  };

  const handleIssueResetCode = async (uid: string, email: string) => {
    if (!adminToken) return;
    setPanelError(null);
    const res = await fetch(`/api/admin/users/${encodeURIComponent(uid)}/reset-code`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`,
      },
    });
    const data = await res.json();
    if (!res.ok) {
      setPanelError(data.error || 'Failed to generate recovery code');
      return;
    }
    setPanelSuccess(`15m recovery code for ${email}: ${data.recoveryCode}`);
  };

  const handleProcessAction = async (uid: string, action: 'stop' | 'restart') => {
    if (!adminToken) return;
    setPanelError(null);
    const res = await fetch(`/api/admin/processes/${encodeURIComponent(uid)}/${action}`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`,
      },
    });
    const data = await res.json();
    if (!res.ok) {
      setPanelError(data.error || `Failed to ${action} process`);
    } else {
      setPanelSuccess(`Process ${action} executed.`);
    }
    await loadOverview();
  };

  // Direct 1-step ZIP upload + auto-activation (extracts & runs via isolated terminal without reading code)
  const handleDirectZipUpload = async (file: File | null, modeOverride?: 'UPLOAD' | 'REPLACE') => {
    if (!file || !adminToken || uploading) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setPanelError('Only .zip archives are accepted.');
      return;
    }

    setUploading(true);
    setUploadingFilename(file.name);
    setUploadProgress(0);
    setPanelError(null);
    setPanelSuccess(null);

    try {
      const formData = new FormData();
      formData.append('mode', modeOverride || (activePackage ? 'REPLACE' : 'UPLOAD'));
      formData.append('file', file);

      const uploadedVersion = await new Promise<PackageVersionRecord>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/admin/packages/upload');
        xhr.withCredentials = true;
        xhr.setRequestHeader('Authorization', `Bearer ${adminToken}`);
        xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            setUploadProgress(Math.round((ev.loaded / ev.total) * 100));
          }
        };

        xhr.onload = () => {
          try {
            const parsed = JSON.parse(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(parsed.version);
            } else {
              reject(new Error(parsed.error || 'Upload failed'));
            }
          } catch {
            reject(new Error('Invalid server response during ZIP upload.'));
          }
        };

        xhr.onerror = () => reject(new Error('Network error while uploading ZIP.'));
        xhr.send(formData);
      });

      setUploadProgress(100);
      setPanelSuccess(
        `Uploaded & activated ${uploadedVersion.original_filename} (${uploadedVersion.version_label}) — Ready to run.`
      );
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'ZIP upload failed.');
    } finally {
      setUploading(false);
      setUploadingFilename(null);
    }
  };

  const handleTestCompatibility = async (versionId: string) => {
    if (!adminToken) return;
    setTestingVersionId(versionId);
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch(`/api/admin/packages/${encodeURIComponent(versionId)}/test`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          entryPoint: entryOverrideByVersion[versionId] || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Package preparation failed');
      setPanelSuccess(
        `Prepared ${data.version.version_label} (Entry: ${data.version.entry_point || 'auto'}).`
      );
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Package preparation failed.');
    } finally {
      setTestingVersionId(null);
    }
  };

  const handleActivateVersion = async (versionId: string, mode: 'ACTIVATE' | 'ROLLBACK') => {
    if (!adminToken) return;
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch(`/api/admin/packages/${encodeURIComponent(versionId)}/activate`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Activation failed');
      setPanelSuccess(
        `${mode === 'ROLLBACK' ? 'Switched to' : 'Activated'} ${data.version.version_label} (${data.version.original_filename}).`
      );
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Activation failed.');
    }
  };

  const handleDeletePackage = async (versionId: string, filename: string) => {
    if (!adminToken) return;
    setPanelError(null);
    setPanelSuccess(null);
    try {
      const res = await fetch(`/api/admin/packages/${encodeURIComponent(versionId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete package failed');
      setPanelSuccess(`Deleted ${filename}.`);
      await loadOverview();
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Delete package failed.');
    }
  };

  // Unauthenticated Admin Login / Auto-Verifying Phone-Ratio Deck
  if (!adminToken) {
    return (
      <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] text-slate-100 flex items-center justify-center sm:p-4">
        <img
          src="/src/assets/images/cyber_command_backdrop_1796999867128.jpg"
          alt=""
          aria-hidden="true"
          referrerPolicy="no-referrer"
          className="hidden sm:block absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
        />
        <div className="hidden sm:block absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,#03050c_78%)] pointer-events-none" />

        <div className="relative z-10 w-full h-full sm:max-w-[440px] sm:h-[min(95dvh,860px)] sm:p-[1.5px] sm:rounded-[26px] sm:rgb-border-animated sm:rgb-glow-purple">
          <div className="w-full h-full bg-[#060914] sm:rounded-[24.5px] flex flex-col justify-between overflow-y-auto cyber-scroll px-5 py-4 gap-4">
            <header className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-800/80 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg p-[1px] rgb-border-animated shrink-0">
                  <img
                    src="/src/assets/images/abit_boss_logo_1797068239509.jpg"
                    alt="ABIT BOSS Logo"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover rounded-[7px] bg-black"
                  />
                </div>
                <span className="font-display text-sm font-bold text-white">ABIT BOSS ADMIN</span>
              </div>
              <button
                type="button"
                onClick={onBackToUser}
                className="h-8 px-3 rounded-lg text-xs font-medium text-cyan-200 bg-cyan-500/15 border border-cyan-400/40 hover:bg-cyan-500/25 transition-colors"
              >
                Console
              </button>
            </header>

            {autoGoogleChecking ? (
              <div className="my-auto flex flex-col items-center gap-3 text-center">
                <div className="w-8 h-8 rounded-full border-2 border-purple-400 border-t-transparent animate-spin" />
                <p className="text-xs font-mono text-slate-300">Verifying Owner Access...</p>
              </div>
            ) : (
              <div className="space-y-4 my-auto">
                <div>
                  <h1 className="font-display text-xl font-bold text-white">
                    {setupRequired ? 'Claim Admin Access' : 'Administrator Login'}
                  </h1>
                  <p className="text-xs text-slate-400 mt-1">
                    Instant login with <span className="text-cyan-300 font-mono">{OWNER_ADMIN_EMAIL}</span> or sign in with your Username & Login Key.
                  </p>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/40 text-xs text-red-200 space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                      <span>{authError}</span>
                    </div>
                    {showGoogleFallback && (
                      <div className="flex flex-wrap gap-2 pl-6">
                        <button
                          type="button"
                          onClick={handleOwnerGoogleRedirect}
                          className="px-2.5 py-1 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-200"
                        >
                          Redirect Login
                        </button>
                        <a
                          href={window.location.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2.5 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 inline-flex items-center gap-1"
                        >
                          <span>Open in New Tab</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  disabled={authBusy}
                  onClick={handleOwnerGoogleLogin}
                  className="w-full py-2.5 px-4 rounded-xl bg-white text-slate-950 font-semibold text-sm hover:bg-slate-100 transition-colors flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Shield className="w-4 h-4 text-purple-600" />
                  <span>Instant Login ({OWNER_ADMIN_EMAIL})</span>
                </button>

                <div className="relative flex items-center">
                  <div className="flex-grow border-t border-slate-800" />
                  <span className="shrink mx-3 text-[11px] text-slate-500">or Username & Password</span>
                  <div className="flex-grow border-t border-slate-800" />
                </div>

                {statusLoading ? (
                  <p className="text-xs text-slate-400">Checking admin status...</p>
                ) : (
                  <form onSubmit={setupRequired ? handleFirstSetup : handleLogin} className="space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        Admin Username
                      </label>
                      <input
                        type="text"
                        required
                        value={loginUser}
                        onChange={(e) => setLoginUser(e.target.value)}
                        placeholder="Enter admin username"
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-purple-400"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        Admin Password / Login Key {setupRequired ? '(min 8 chars)' : ''}
                      </label>
                      <input
                        type="password"
                        required
                        value={loginPass}
                        onChange={(e) => setLoginPass(e.target.value)}
                        placeholder="••••••••"
                        className="w-full px-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-purple-400"
                      />
                    </div>

                    {setupRequired && (
                      <div>
                        <label className="block text-xs font-medium text-slate-300 mb-1">
                          Confirm Password / Key
                        </label>
                        <input
                          type="password"
                          required
                          value={confirmSetupPass}
                          onChange={(e) => setConfirmSetupPass(e.target.value)}
                          placeholder="••••••••"
                          className="w-full px-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-purple-400"
                        />
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={authBusy}
                      className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-500 via-cyan-500 to-purple-500 text-white font-semibold text-sm hover:opacity-95 transition-opacity disabled:opacity-50"
                    >
                      {authBusy
                        ? 'Verifying...'
                        : setupRequired
                        ? 'Create Admin & Enter'
                        : 'Sign In with Username'}
                    </button>
                  </form>
                )}
              </div>
            )}

            <footer className="text-center text-[11px] text-slate-500 pt-2 border-t border-slate-800/60 shrink-0">
              Protected Admin Access · ABIT FFYT GUILD BOTS
            </footer>
          </div>
        </div>
      </div>
    );
  }

  const filteredKeys = keys.filter((k) => keyFilter === 'ALL' || k.status === keyFilter);

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] text-slate-100 flex items-center justify-center sm:p-4">
      <img
        src="/src/assets/images/cyber_command_backdrop_1796999867128.jpg"
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        className="hidden sm:block absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
      />
      <div className="hidden sm:block absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,#03050c_78%)] pointer-events-none" />

      {/* Phone-Ratio 9:16 Cyber Admin Deck */}
      <div className="relative z-10 w-full h-full sm:max-w-[460px] sm:h-[min(95dvh,860px)] sm:p-[1.5px] sm:rounded-[26px] sm:rgb-border-animated sm:rgb-glow-purple">
        <div className="w-full h-full bg-[#060914] sm:rounded-[24.5px] flex flex-col overflow-hidden">
          {/* Header */}
          <header className="shrink-0 px-4 pt-3 pb-2.5 border-b border-slate-800/80 bg-[#080C18] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg p-[1px] rgb-border-animated shrink-0">
                  <img
                    src="/src/assets/images/abit_boss_logo_1797068239509.jpg"
                    alt="ABIT BOSS Logo"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover rounded-[7px] bg-black"
                  />
                </div>
                <div className="min-w-0">
                  <h1 className="font-display text-sm font-bold text-white truncate">
                    ABIT BOSS ADMIN
                  </h1>
                  <p className="text-[10px] font-mono text-cyan-300 truncate">{adminUsername}</p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowCredsModal((v) => !v)}
                  title="Admin Username & Password"
                  aria-label="Admin Credentials"
                  className="h-8 w-8 rounded-lg bg-slate-900 border border-slate-700 text-slate-300 hover:text-cyan-300 flex items-center justify-center"
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onBackToUser}
                  className="h-8 px-2.5 rounded-lg text-xs font-medium text-cyan-200 bg-cyan-500/15 border border-cyan-400/40 hover:bg-cyan-500/25 transition-colors whitespace-nowrap"
                >
                  Console
                </button>
                <button
                  type="button"
                  onClick={handleAdminLogout}
                  title="Logout Admin"
                  aria-label="Logout Admin"
                  className="h-8 w-8 rounded-lg text-red-200 bg-red-500/15 border border-red-500/40 hover:bg-red-500/25 flex items-center justify-center"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Compact 5-Tab Bar */}
            <nav className="grid grid-cols-5 gap-1">
              {(
                [
                  ['packages', 'ZIP', Package],
                  ['keys', 'Keys', KeyRound],
                  ['processes', 'Bots', Activity],
                  ['users', 'Users', Users],
                  ['logs', 'Logs', FileText],
                ] as Array<[AdminTab, string, typeof Package]>
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={`py-1.5 px-1 rounded-lg text-[11px] font-medium flex items-center justify-center gap-1 transition-colors whitespace-nowrap ${
                    tab === id
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/40'
                      : 'bg-[#040711] text-slate-400 border border-slate-800/80 hover:text-white'
                  }`}
                >
                  <Icon className="w-3 h-3 shrink-0" />
                  <span>{label}</span>
                </button>
              ))}
            </nav>
          </header>

          {/* Scrollable Body Inside Phone Frame */}
          <main className="flex-1 min-h-0 overflow-y-auto cyber-scroll px-3.5 py-3 space-y-3">
            {/* Set/Update Admin Credentials Panel */}
            {showCredsModal && (
              <form
                onSubmit={handleSaveCredentials}
                className="p-3.5 rounded-xl bg-purple-500/10 border border-purple-400/40 space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-purple-200 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5" />
                    <span>Set Admin Username & Login Key</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowCredsModal(false)}
                    className="text-[11px] text-slate-400 hover:text-white"
                  >
                    Close
                  </button>
                </div>
                <input
                  type="text"
                  required
                  value={credUsername}
                  onChange={(e) => setCredUsername(e.target.value)}
                  placeholder="Admin Username (e.g. ABIT FFYT)"
                  className="w-full px-3 py-2 rounded-lg bg-[#03050c] border border-slate-700 text-xs text-white"
                />
                <input
                  type="password"
                  required
                  value={credPassword}
                  onChange={(e) => setCredPassword(e.target.value)}
                  placeholder="New Admin Password / Key (min 8 chars)"
                  className="w-full px-3 py-2 rounded-lg bg-[#03050c] border border-slate-700 text-xs text-white"
                />
                <button
                  type="submit"
                  className="w-full py-2 rounded-lg bg-purple-500 text-white font-semibold text-xs hover:bg-purple-400 transition-colors"
                >
                  Save Username & Password
                </button>
              </form>
            )}

            {/* Mandatory Password Rotation Banner if bootstrapped via env var */}
            {mustChangePassword && !showCredsModal && (
              <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/40 space-y-2.5">
                <div className="flex items-start gap-2">
                  <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <p className="text-[11px] text-amber-100">
                    Update initial bootstrap password for <span className="font-mono font-bold">{adminUsername}</span>:
                  </p>
                </div>
                <form onSubmit={handleChangePassword} className="space-y-2">
                  <input
                    type="password"
                    required
                    value={curPass}
                    onChange={(e) => setCurPass(e.target.value)}
                    placeholder="Current password"
                    className="w-full px-3 py-1.5 rounded-lg bg-[#03050c] border border-slate-700 text-xs text-white"
                  />
                  <input
                    type="password"
                    required
                    value={newPass}
                    onChange={(e) => setNewPass(e.target.value)}
                    placeholder="New password (min 8 chars)"
                    className="w-full px-3 py-1.5 rounded-lg bg-[#03050c] border border-slate-700 text-xs text-white"
                  />
                  <button
                    type="submit"
                    className="w-full py-1.5 rounded-lg bg-amber-500 text-slate-950 font-semibold text-xs"
                  >
                    Update Password
                  </button>
                </form>
              </div>
            )}

            {passNotice && (
              <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-200">
                {passNotice}
              </div>
            )}
            {panelError && (
              <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/40 text-xs text-red-200 flex items-center justify-between gap-2">
                <span>{panelError}</span>
                <button type="button" onClick={() => setPanelError(null)} className="underline shrink-0">
                  ×
                </button>
              </div>
            )}
            {panelSuccess && (
              <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-200 flex items-center justify-between gap-2">
                <span>{panelSuccess}</span>
                <button type="button" onClick={() => setPanelSuccess(null)} className="underline shrink-0">
                  ×
                </button>
              </div>
            )}

            {/* TAB 1: DIRECT BOT ZIP UPLOAD & MANAGEMENT */}
            {tab === 'packages' && (
              <div className="space-y-3">
                {/* Active Status Grid */}
                <section className="grid grid-cols-2 gap-2">
                  <div className="bg-[#0B1020] border border-slate-800 rounded-xl p-3">
                    <p className="text-[10px] text-slate-400">Active ZIP</p>
                    <p className="text-xs font-semibold text-white mt-0.5 truncate">
                      {activePackage ? activePackage.original_filename : 'Not Installed'}
                    </p>
                  </div>
                  <div className="bg-[#0B1020] border border-slate-800 rounded-xl p-3">
                    <p className="text-[10px] text-slate-400">Worker Status</p>
                    <p className="text-xs font-mono font-semibold text-cyan-300 mt-0.5 truncate">
                      {activePackage ? `${activePackage.version_label} · ${activePackage.compatibility_status}` : 'Waiting ZIP'}
                    </p>
                  </div>
                </section>

                {/* Direct 1-Tap / Drag-and-Drop ZIP Upload */}
                <section className="p-[1.5px] rounded-2xl rgb-border-animated">
                  <div className="bg-[#090E1D] rounded-[15px] p-4 space-y-3">
                    <div>
                      <h2 className="font-display text-sm font-bold text-white flex items-center gap-2">
                        <Package className="w-4 h-4 text-cyan-400" />
                        <span>Direct Bot ZIP Upload</span>
                      </h2>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Select any <span className="font-mono text-cyan-300">.zip</span> package. Extracts &amp; activates automatically for isolated terminal execution without inspecting your code.
                      </p>
                    </div>

                    <input
                      ref={replaceInputRef}
                      type="file"
                      accept=".zip,application/zip,application/x-zip-compressed,application/octet-stream,*/*"
                      disabled={uploading}
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0] || null;
                        e.target.value = '';
                        void handleDirectZipUpload(f, 'REPLACE');
                      }}
                    />

                    <label
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(true);
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        const f = e.dataTransfer.files?.[0] || null;
                        void handleDirectZipUpload(f);
                      }}
                      className={`block border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors ${
                        dragOver
                          ? 'border-cyan-400 bg-cyan-500/10'
                          : 'border-slate-700 hover:border-cyan-500/60 bg-[#040711]'
                      }`}
                    >
                      <input
                        type="file"
                        accept=".zip,application/zip,application/x-zip-compressed,application/octet-stream,*/*"
                        disabled={uploading}
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0] || null;
                          e.target.value = '';
                          void handleDirectZipUpload(f);
                        }}
                      />
                      <Upload className={`w-7 h-7 mx-auto mb-2 ${uploading ? 'text-purple-400 animate-bounce' : 'text-cyan-400'}`} />
                      {uploading ? (
                        <div className="space-y-1">
                          <p className="text-xs font-semibold text-white truncate">
                            Uploading &amp; activating {uploadingFilename}...
                          </p>
                          <p className="text-xs font-mono text-cyan-300">{uploadProgress}%</p>
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <p className="text-xs font-semibold text-white">
                            Tap to Choose Bot ZIP (or Drag &amp; Drop)
                          </p>
                          <p className="text-[11px] text-slate-500">
                            Direct upload · Auto-activated · Runs cleanly in terminal
                          </p>
                        </div>
                      )}
                    </label>

                    {uploading && (
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-cyan-400 to-purple-500 transition-all"
                          style={{ width: `${uploadProgress}%` }}
                        />
                      </div>
                    )}
                  </div>
                </section>

                {/* Uploaded Versions & Management (Activate / Replace / Delete) */}
                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-display text-xs font-bold text-white uppercase tracking-wider">
                      Uploaded Packages ({versions.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => void loadOverview()}
                      className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[11px] text-slate-300 hover:text-white flex items-center gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Refresh</span>
                    </button>
                  </div>

                  {versions.length === 0 ? (
                    <p className="text-xs text-slate-400 py-4 text-center">
                      No ZIP uploaded yet. Pick a <span className="font-mono text-cyan-300">.zip</span> package above.
                    </p>
                  ) : (
                    <div className="space-y-2.5">
                      {versions.map((ver) => {
                        const files = (() => {
                          try {
                            return (JSON.parse(ver.file_tree_json) as string[]).filter(
                              (f) => f.endsWith('.py') || f.endsWith('.sh')
                            );
                          } catch {
                            return [];
                          }
                        })();
                        const deps = (() => {
                          try {
                            return JSON.parse(ver.dependencies_json) as string[];
                          } catch {
                            return [];
                          }
                        })();

                        return (
                          <div
                            key={ver.id}
                            className={`p-3 rounded-xl border space-y-2.5 ${
                              ver.is_active
                                ? 'bg-cyan-500/5 border-cyan-500/50'
                                : 'bg-[#070B16] border-slate-800'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-display font-bold text-white text-xs truncate">
                                    {ver.original_filename}
                                  </span>
                                  <span className="text-[11px] font-mono text-cyan-300">
                                    {ver.version_label}
                                  </span>
                                  {ver.is_active === 1 && (
                                    <span className="text-[10px] font-mono font-bold text-emerald-300">
                                      ● ACTIVE
                                    </span>
                                  )}
                                </div>
                                <p className="text-[10px] text-slate-400 mt-0.5">
                                  {formatBytes(ver.file_size)} · {deps.length > 0 ? `${deps.length} deps` : 'Ready'} · {formatDate(ver.created_at)}
                                </p>
                              </div>

                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 text-cyan-300 border-cyan-500/40 bg-cyan-500/10">
                                {ver.compatibility_status === 'INCOMPATIBLE' ? 'READY' : ver.compatibility_status}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap">
                              <select
                                value={entryOverrideByVersion[ver.id] ?? ver.entry_point ?? ''}
                                onChange={(e) =>
                                  setEntryOverrideByVersion((prev) => ({ ...prev, [ver.id]: e.target.value }))
                                }
                                className="flex-1 min-w-[120px] px-2 py-1.5 rounded bg-black border border-slate-700 text-[11px] font-mono text-cyan-200"
                              >
                                {files.length === 0 ? (
                                  <option value="">Auto Entry</option>
                                ) : (
                                  files.map((f) => (
                                    <option key={f} value={f}>
                                      {f}
                                    </option>
                                  ))
                                )}
                              </select>

                              <button
                                type="button"
                                disabled={testingVersionId === ver.id}
                                onClick={() => handleTestCompatibility(ver.id)}
                                className="px-2 py-1.5 rounded-lg bg-purple-500/20 border border-purple-400/50 text-purple-200 text-[11px] font-medium disabled:opacity-40 flex items-center gap-1 shrink-0"
                              >
                                <Play className="w-3 h-3" />
                                <span>{testingVersionId === ver.id ? '...' : 'Prepare'}</span>
                              </button>

                              {ver.is_active === 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleActivateVersion(ver.id, activePackage ? 'ROLLBACK' : 'ACTIVATE')
                                  }
                                  className="px-2 py-1.5 rounded-lg bg-cyan-500/25 border border-cyan-400/60 text-cyan-100 text-[11px] font-semibold flex items-center gap-1 shrink-0"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>Activate</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={uploading}
                                onClick={() => replaceInputRef.current?.click()}
                                className="px-2 py-1.5 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-200 text-[11px] font-medium disabled:opacity-40 flex items-center gap-1 shrink-0"
                              >
                                <Upload className="w-3 h-3" />
                                <span>Replace</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => handleDeletePackage(ver.id, ver.original_filename)}
                                aria-label={`Delete ${ver.original_filename}`}
                                className="px-2 py-1.5 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 text-[11px] font-medium hover:bg-red-500/25 flex items-center gap-1 shrink-0"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            </div>

                            {ver.validation_report && (
                              <pre className="p-2 rounded-lg bg-black border border-slate-800 text-[10px] font-mono text-slate-300 whitespace-pre-wrap max-h-24 overflow-y-auto cyber-scroll">
                                {ver.validation_report}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 2: ACCESS KEY GENERATOR & REGISTRY */}
            {tab === 'keys' && (
              <div className="space-y-3">
                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-3">
                  <h2 className="font-display text-sm font-bold text-white flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-purple-400" />
                    <span>Generate Access Keys</span>
                  </h2>

                  <form onSubmit={handleGenerateKeys} className="space-y-3">
                    <div className="grid grid-cols-3 gap-1.5">
                      {(
                        [
                          ['1h', '1 Hour'],
                          ['3h', '3 Hours'],
                          ['6h', '6 Hours'],
                          ['12h', '12 Hours'],
                          ['24h', '24 Hours'],
                          ['custom', 'Custom'],
                        ] as const
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setDurationPreset(val)}
                          className={`py-1.5 px-2 rounded-lg text-[11px] font-medium border transition-colors ${
                            durationPreset === val
                              ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                              : 'bg-[#050811] border-slate-700 text-slate-300'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      {durationPreset === 'custom' && (
                        <div className="col-span-2">
                          <label className="block text-[10px] text-slate-400 mb-1">Custom Minutes</label>
                          <input
                            type="number"
                            min={1}
                            max={525600}
                            value={customMinutes}
                            onChange={(e) => setCustomMinutes(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[#050811] border border-slate-700 text-xs font-mono text-white"
                          />
                        </div>
                      )}
                      <div>
                        <label className="block text-[10px] text-slate-400 mb-1">Quantity (1-25)</label>
                        <input
                          type="number"
                          min={1}
                          max={25}
                          value={keyQuantity}
                          onChange={(e) => setKeyQuantity(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#050811] border border-slate-700 text-xs font-mono text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-400 mb-1">Max Uses</label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={keyMaxUses}
                          onChange={(e) => setKeyMaxUses(e.target.value)}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#050811] border border-slate-700 text-xs font-mono text-white"
                        />
                      </div>
                      <div className="col-span-2">
                        <label className="block text-[10px] text-slate-400 mb-1">Bind User Email (optional)</label>
                        <input
                          type="email"
                          value={assignedEmail}
                          onChange={(e) => setAssignedEmail(e.target.value)}
                          placeholder="Leave blank for any user"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[#050811] border border-slate-700 text-xs text-white placeholder-slate-500"
                        />
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={generatingKeys}
                      className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-500 to-cyan-500 text-white font-semibold text-xs hover:opacity-95 transition-opacity disabled:opacity-50"
                    >
                      {generatingKeys ? 'Generating Key...' : 'Generate Access Key(s)'}
                    </button>
                  </form>

                  {/* Immediate Highlighted Generated Keys Box */}
                  {newlyGeneratedKeys.length > 0 && (
                    <div className="p-3 rounded-xl bg-cyan-500/10 border border-cyan-400/50 space-y-2">
                      <p className="text-[11px] font-semibold text-cyan-200">
                        Latest Generated Key{newlyGeneratedKeys.length > 1 ? 's' : ''}:
                      </p>
                      {newlyGeneratedKeys.map((k) => (
                        <div
                          key={k.id}
                          className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-black/80 border border-slate-800"
                        >
                          <div className="min-w-0">
                            <p className="font-mono text-xs font-bold text-cyan-300 truncate">
                              {k.keyCode}
                            </p>
                            <p className="text-[10px] font-mono text-slate-400">{k.durationLabel}</p>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard.writeText(k.keyCode);
                              setCopiedKeyId(k.id);
                              window.setTimeout(() => setCopiedKeyId(null), 1500);
                            }}
                            className="px-2.5 py-1 rounded bg-cyan-500/20 border border-cyan-400/50 text-[11px] text-cyan-200 flex items-center gap-1 shrink-0"
                          >
                            {copiedKeyId === k.id ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Keys Registry */}
                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-xs font-bold text-white uppercase">
                      Keys ({filteredKeys.length})
                    </h3>
                    <div className="flex items-center gap-1 overflow-x-auto">
                      {(['ALL', 'UNUSED', 'ACTIVE', 'EXPIRED', 'REVOKED'] as const).map((status) => (
                        <button
                          key={status}
                          type="button"
                          onClick={() => setKeyFilter(status)}
                          className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                            keyFilter === status
                              ? 'bg-cyan-500/20 text-cyan-200'
                              : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          {status}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredKeys.length === 0 ? (
                    <p className="text-xs text-slate-400 text-center py-4">No keys match this filter.</p>
                  ) : (
                    <div className="space-y-2">
                      {filteredKeys.slice(0, 60).map((k) => (
                        <div
                          key={k.id}
                          className="p-2.5 rounded-lg bg-[#050811] border border-slate-800 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-xs font-bold text-cyan-300 truncate">
                                {k.key_code}
                              </span>
                              <button
                                type="button"
                                onClick={async () => {
                                  await navigator.clipboard.writeText(k.key_code);
                                  setCopiedKeyId(k.id);
                                  window.setTimeout(() => setCopiedKeyId(null), 1500);
                                }}
                                className="text-slate-400 hover:text-white"
                                aria-label="Copy key"
                              >
                                {copiedKeyId === k.id ? (
                                  <Check className="w-3 h-3 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                            <p className="text-[10px] font-mono text-slate-400 truncate">
                              {k.duration_label} · {k.uses_count}/{k.max_uses} uses ·{' '}
                              <span
                                className={
                                  k.status === 'ACTIVE'
                                    ? 'text-emerald-300'
                                    : k.status === 'UNUSED'
                                    ? 'text-cyan-300'
                                    : 'text-red-400'
                                }
                              >
                                {k.status}
                              </span>
                              {k.assigned_email ? ` · ${k.assigned_email}` : ''}
                            </p>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {(k.status === 'ACTIVE' || k.status === 'UNUSED') && (
                              <button
                                type="button"
                                onClick={() => handleRevokeKey(k.id)}
                                className="px-2 py-1 rounded bg-amber-500/15 border border-amber-500/40 text-[10px] text-amber-300 hover:bg-amber-500/25 shrink-0"
                              >
                                Revoke
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleDeleteKey(k.id, k.key_code)}
                              aria-label={`Delete key ${k.key_code}`}
                              className="px-2 py-1 rounded bg-red-500/15 border border-red-500/40 text-[10px] text-red-300 hover:bg-red-500/25 flex items-center gap-1 shrink-0"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Delete</span>
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* TAB 3: BOT PROCESSES */}
            {tab === 'processes' && (
              <div className="space-y-3">
                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                  <h2 className="font-display text-xs font-bold text-white flex items-center gap-1.5 uppercase">
                    <Activity className="w-4 h-4 text-cyan-400" />
                    <span>Bot Processes ({processes.length})</span>
                  </h2>

                  {processes.length === 0 ? (
                    <p className="text-xs text-slate-400 py-4 text-center">No bot processes started yet.</p>
                  ) : (
                    <div className="space-y-2">
                      {processes.map((p) => (
                        <div
                          key={p.uid}
                          className="p-2.5 rounded-lg bg-[#050811] border border-slate-800 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-white truncate">
                                {p.display_name || 'User'}
                              </p>
                              <p className="text-[10px] font-mono text-slate-400 truncate">
                                {p.email || p.uid}
                              </p>
                            </div>
                            <span
                              className={`text-[10px] font-mono font-bold ${
                                p.status === 'RUNNING'
                                  ? 'text-emerald-300'
                                  : p.status === 'EXPIRED' || p.status === 'ERROR'
                                  ? 'text-red-400'
                                  : 'text-slate-300'
                              }`}
                            >
                              {p.status} {p.pid ? `(${p.pid})` : ''}
                            </span>
                          </div>

                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-[10px] font-mono text-purple-300 truncate">
                              {p.key_code || 'No Key'} · {p.version_label || '—'}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => setInspectedUid(p.uid)}
                                className="px-2 py-1 rounded bg-cyan-500/15 border border-cyan-500/40 text-[10px] text-cyan-200"
                              >
                                Logs
                              </button>
                              <button
                                type="button"
                                onClick={() => handleProcessAction(p.uid, 'restart')}
                                className="px-2 py-1 rounded bg-purple-500/15 border border-purple-500/40 text-[10px] text-purple-200"
                              >
                                Restart
                              </button>
                              <button
                                type="button"
                                onClick={() => handleProcessAction(p.uid, 'stop')}
                                className="px-2 py-1 rounded bg-red-500/15 border border-red-500/40 text-[10px] text-red-300"
                              >
                                Stop
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {inspectedUid && (
                  <section className="bg-black border border-cyan-500/40 rounded-xl overflow-hidden">
                    <div className="px-3 py-2 bg-[#090E1C] border-b border-slate-800 flex items-center justify-between">
                      <span className="text-[11px] font-mono text-cyan-300 flex items-center gap-1.5 truncate">
                        <TerminalIcon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{inspectedUid}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setInspectedUid(null)}
                        className="text-[11px] text-slate-400 hover:text-white"
                      >
                        Close
                      </button>
                    </div>
                    <div className="p-2.5 h-48 overflow-y-auto cyber-scroll font-mono text-[10.5px] space-y-1">
                      {inspectedLogs.map((l) => (
                        <div key={l.id} className="flex gap-1.5 break-all">
                          <span className="text-slate-600">{new Date(l.createdAt).toTimeString().slice(0, 8)}</span>
                          <span className={l.level === 'STDERR' || l.level === 'ERROR' ? 'text-red-400' : 'text-emerald-400'}>
                            {l.message.replace(/\x1b\[[0-9;]*m/g, '')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            )}

            {/* TAB 4: USERS */}
            {tab === 'users' && (
              <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                <h2 className="font-display text-xs font-bold text-white flex items-center gap-1.5 uppercase">
                  <Users className="w-4 h-4 text-cyan-400" />
                  <span>Operators ({users.length})</span>
                </h2>

                <div className="space-y-2">
                  {users.map((u) => (
                    <div
                      key={u.uid}
                      className="p-2.5 rounded-lg bg-[#050811] border border-slate-800 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-white truncate">{u.display_name}</p>
                        <p className="text-[10px] font-mono text-slate-400 truncate">{u.email}</p>
                        <p className="text-[10px] font-mono text-cyan-300">
                          {u.provider} · {u.bot_status || 'STOPPED'}
                        </p>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {u.provider === 'password' && (
                          <button
                            type="button"
                            onClick={() => handleIssueResetCode(u.uid, u.email)}
                            className="px-2 py-1 rounded border border-cyan-500/40 bg-cyan-500/15 text-[10px] text-cyan-200"
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleToggleBan(u.uid, u.is_banned)}
                          className={`px-2 py-1 rounded border text-[10px] flex items-center gap-1 ${
                            u.is_banned
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                              : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                          }`}
                        >
                          <Ban className="w-3 h-3" />
                          <span>{u.is_banned ? 'Unban' : 'Ban'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteUser(u.uid, u.email)}
                          aria-label={`Delete user ${u.email}`}
                          className="px-2 py-1 rounded border border-red-500/40 bg-red-500/15 text-[10px] text-red-300 hover:bg-red-500/25 flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Delete</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* TAB 5: UPLOAD & AUDIT LOGS */}
            {tab === 'logs' && (
              <div className="space-y-3">
                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                  <h2 className="font-display text-xs font-bold text-white flex items-center gap-1.5 uppercase">
                    <FileText className="w-4 h-4 text-cyan-400" />
                    <span>Upload History ({uploadHistory.length})</span>
                  </h2>
                  <div className="space-y-2 max-h-56 overflow-y-auto cyber-scroll">
                    {uploadHistory.length === 0 ? (
                      <p className="text-xs text-slate-500">No uploads yet.</p>
                    ) : (
                      uploadHistory.map((h) => (
                        <div key={h.id} className="p-2 rounded-lg bg-[#050811] border border-slate-800 text-[11px] space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-white truncate">
                              {h.action} · {h.filename}
                            </span>
                            {h.status === 'SUCCESS' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                            )}
                          </div>
                          <p className="text-[10px] text-slate-400">{h.details}</p>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                <section className="bg-[#0B1020] border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                  <h2 className="font-display text-xs font-bold text-white flex items-center gap-1.5 uppercase">
                    <Shield className="w-4 h-4 text-purple-400" />
                    <span>Audit Trail</span>
                  </h2>
                  <div className="space-y-2 max-h-64 overflow-y-auto cyber-scroll">
                    {auditLogs.map((a) => (
                      <div key={a.id} className="p-2 rounded-lg bg-[#050811] border border-slate-800 text-[11px] space-y-0.5">
                        <div className="flex items-center justify-between font-mono text-[10px]">
                          <span className="text-cyan-300">{a.action}</span>
                          <span className="text-slate-500 truncate">{a.actor_id}</span>
                        </div>
                        <p className="text-[10.5px] text-slate-300">{a.details}</p>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
};
