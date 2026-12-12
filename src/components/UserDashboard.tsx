import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  Terminal as TerminalIcon,
  KeyRound,
  PackageCheck,
  Wifi,
  WifiOff,
  Trash2,
  Copy,
  Check,
  AlertTriangle,
  Shield,
  LogOut,
  SendHorizontal,
  X,
  Minus,
  GripVertical,
} from 'lucide-react';
import { auth, exchangeFirebaseForPersistentSession, readPersistentSessionToken } from '../firebase';
import type { AppUser, LogEntry, UserRuntimeSnapshot } from '../types';
import { AccessKeyModal } from './AccessKeyModal';
import { CyberOrbCanvas } from './CyberOrbCanvas';

const SpinWheelArt: React.FC<{ size?: 'sm' | 'lg' }> = ({ size = 'sm' }) => {
  const dimClass = size === 'lg' ? 'w-16 h-16' : 'w-4 h-4';
  return (
    <svg
      viewBox="0 0 64 64"
      className={`${dimClass} shrink-0 animate-[spin_6s_linear_infinite]`}
      aria-hidden="true"
    >
      <circle cx="32" cy="32" r="29" fill="#060914" stroke="#22d3ee" strokeWidth="3" />
      <path d="M32 32 L32 4 A28 28 0 0 1 56.2 18 Z" fill="#06b6d4" opacity="0.85" />
      <path d="M32 32 L56.2 18 A28 28 0 0 1 56.2 46 Z" fill="#a855f7" opacity="0.85" />
      <path d="M32 32 L56.2 46 A28 28 0 0 1 32 60 Z" fill="#ef4444" opacity="0.85" />
      <path d="M32 32 L32 60 A28 28 0 0 1 7.8 46 Z" fill="#10b981" opacity="0.85" />
      <path d="M32 32 L7.8 46 A28 28 0 0 1 7.8 18 Z" fill="#3b82f6" opacity="0.85" />
      <path d="M32 32 L7.8 18 A28 28 0 0 1 32 4 Z" fill="#f59e0b" opacity="0.85" />
      <circle cx="32" cy="32" r="28" fill="none" stroke="#ffffff" strokeOpacity="0.25" strokeWidth="1.5" />
      <circle cx="32" cy="32" r="11" fill="#03050c" stroke="#22d3ee" strokeWidth="2.5" />
    </svg>
  );
};

interface UserDashboardProps {
  user: AppUser;
  onOpenAdmin: () => void;
  onLogout: () => void;
}

function formatDurationHMS(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatLogTime(ts: number): string {
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}

const ANSI_FG_CLASSES: Record<number, string> = {
  30: 'text-slate-500',
  31: 'text-red-400',
  32: 'text-emerald-400',
  33: 'text-amber-300',
  34: 'text-blue-400',
  35: 'text-purple-400',
  36: 'text-cyan-300',
  37: 'text-slate-100',
  90: 'text-slate-400',
  91: 'text-red-300',
  92: 'text-emerald-300',
  93: 'text-yellow-300',
  94: 'text-sky-300',
  95: 'text-fuchsia-300',
  96: 'text-cyan-200',
  97: 'text-white',
};

function renderAnsiText(text: string, defaultColorClass: string): React.ReactNode {
  const sgrRegex = /\x1b\[([0-9;]*)m/g;
  if (!sgrRegex.test(text)) {
    return text;
  }
  sgrRegex.lastIndex = 0;

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let fgClass = defaultColorClass;
  let bold = false;
  let dim = false;
  let idx = 0;

  let match: RegExpExecArray | null;
  while ((match = sgrRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const chunk = text.slice(lastIndex, match.index);
      const cls = [fgClass, bold ? 'font-bold' : '', dim ? 'opacity-70' : '']
        .filter(Boolean)
        .join(' ');
      nodes.push(
        <span key={idx++} className={cls}>
          {chunk}
        </span>
      );
    }

    const codes = (match[1] || '0')
      .split(';')
      .map((n) => Number.parseInt(n || '0', 10))
      .filter((n) => !Number.isNaN(n));

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) {
        fgClass = defaultColorClass;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        fgClass = defaultColorClass;
      } else if (ANSI_FG_CLASSES[code]) {
        fgClass = ANSI_FG_CLASSES[code];
      } else if (code === 38 && codes[i + 1] === 5) {
        i += 2; // skip 256-color index
      } else if (code === 38 && codes[i + 1] === 2) {
        i += 4; // skip RGB 24-bit tuple
      }
    }
    lastIndex = sgrRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    const chunk = text.slice(lastIndex);
    const cls = [fgClass, bold ? 'font-bold' : '', dim ? 'opacity-70' : '']
      .filter(Boolean)
      .join(' ');
    nodes.push(
      <span key={idx++} className={cls}>
        {chunk}
      </span>
    );
  }

  return nodes;
}

export const UserDashboard: React.FC<UserDashboardProps> = ({
  user,
  onOpenAdmin,
  onLogout,
}) => {
  const [snapshot, setSnapshot] = useState<UserRuntimeSnapshot | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState<'START' | 'STOP' | 'RESTART' | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [isKeyModalOpen, setIsKeyModalOpen] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [consoleInput, setConsoleInput] = useState('');
  const [sendingCmd, setSendingCmd] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [isWheelMinimized, setIsWheelMinimized] = useState(false);
  const [floatingOrbOnly, setFloatingOrbOnly] = useState(false);
  const [wheelCorner, setWheelCorner] = useState<'br' | 'bl' | 'tr' | 'tl'>('br');
  const [pendingWarningAction, setPendingWarningAction] = useState<'STOP' | 'RESTART' | null>(null);
  const [orbPulse, setOrbPulse] = useState(0);

  const terminalEndRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const getFreshToken = async (forceRefresh = false): Promise<string> => {
    if (auth.currentUser) {
      try {
        return await auth.currentUser.getIdToken(forceRefresh);
      } catch {
        // fall back to persistent device token
      }
    }
    const saved = readPersistentSessionToken();
    if (saved) return saved;
    return user.getToken();
  };

  const authorizedFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const token = await getFreshToken(false);
    const buildHeaders = (tok: string) => ({
      ...(init.headers || {}),
      Authorization: `Bearer ${tok}`,
    });

    let res = await fetch(url, {
      ...init,
      credentials: 'include',
      headers: buildHeaders(token),
    });

    if (res.status === 401 && auth.currentUser) {
      try {
        const refreshed = await auth.currentUser.getIdToken(true);
        res = await fetch(url, {
          ...init,
          credentials: 'include',
          headers: buildHeaders(refreshed),
        });
      } catch {
        // try exchanging for fresh durable session token
      }
      if (res.status === 401 && auth.currentUser) {
        const exchanged = await exchangeFirebaseForPersistentSession(auth.currentUser);
        if (exchanged) {
          res = await fetch(url, {
            ...init,
            credentials: 'include',
            headers: buildHeaders(exchanged),
          });
        }
      }
    }

    if (res.status === 401) {
      const saved = readPersistentSessionToken();
      if (saved && saved !== token) {
        res = await fetch(url, {
          ...init,
          credentials: 'include',
          headers: buildHeaders(saved),
        });
      }
    }

    if (res.status === 401) {
      void onLogout();
    }
    return res;
  };

  const fetchInitialStatus = async () => {
    try {
      const res = await authorizedFetch('/api/bot/status');
      if (!res.ok) {
        if (res.status === 401) return;
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to load bot status');
      }
      const data = (await res.json()) as { state: UserRuntimeSnapshot; logs: LogEntry[] };
      setSnapshot(data.state);
      setLogs(data.logs || []);
      setFeedback((prev) => (prev?.type === 'error' ? null : prev));
      if (data.state.accessKey?.expiresAt && data.state.accessKey.status === 'ACTIVE') {
        const rem = Math.max(0, Math.floor((data.state.accessKey.expiresAt - Date.now()) / 1000));
        setRemainingSeconds(rem);
      } else {
        setRemainingSeconds(0);
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to reach backend server.',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchInitialStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.uid]);

  useEffect(() => {
    let closedByEffect = false;
    let reconnectTimer: number | null = null;

    const connectWs = async () => {
      try {
        const idToken = await getFreshToken(false);
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/ws?token=${encodeURIComponent(idToken)}`);
        wsRef.current = ws;

        ws.onopen = () => setWsConnected(true);

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data as string) as
              | { type: 'history'; logs: LogEntry[] }
              | { type: 'log'; entry: LogEntry }
              | { type: 'state'; state: UserRuntimeSnapshot };

            if (msg.type === 'history') {
              setLogs(msg.logs || []);
            } else if (msg.type === 'log') {
              setOrbPulse((n) => n + 1);
              setLogs((prev) => {
                if (prev.some((l) => l.id === msg.entry.id)) return prev;
                return [...prev.slice(-499), msg.entry];
              });
            } else if (msg.type === 'state') {
              setSnapshot(msg.state);
              if (msg.state.accessKey?.expiresAt && msg.state.accessKey.status === 'ACTIVE') {
                setRemainingSeconds(
                  Math.max(0, Math.floor((msg.state.accessKey.expiresAt - Date.now()) / 1000))
                );
              } else {
                setRemainingSeconds(0);
              }
            }
          } catch {
            // ignore malformed ws message
          }
        };

        ws.onclose = () => {
          setWsConnected(false);
          if (!closedByEffect) {
            reconnectTimer = window.setTimeout(() => {
              void connectWs();
            }, 3000);
          }
        };
      } catch {
        setWsConnected(false);
      }
    };

    void connectWs();

    const handleResumeSync = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      void fetchInitialStatus();
      const ws = wsRef.current;
      if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) {
        if (reconnectTimer) window.clearTimeout(reconnectTimer);
        void connectWs();
      }
    };

    document.addEventListener('visibilitychange', handleResumeSync);
    window.addEventListener('pageshow', handleResumeSync);
    window.addEventListener('focus', handleResumeSync);
    window.addEventListener('online', handleResumeSync);

    return () => {
      closedByEffect = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', handleResumeSync);
      window.removeEventListener('pageshow', handleResumeSync);
      window.removeEventListener('focus', handleResumeSync);
      window.removeEventListener('online', handleResumeSync);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  useEffect(() => {
    const expiresAt = snapshot?.accessKey?.expiresAt;
    const status = snapshot?.accessKey?.status;
    if (!expiresAt || status !== 'ACTIVE') {
      setRemainingSeconds(0);
      return;
    }

    const update = () => {
      const rem = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
      setRemainingSeconds(rem);
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [snapshot?.accessKey?.expiresAt, snapshot?.accessKey?.status]);

  useEffect(() => {
    terminalEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs.length]);

  const handleStartWithKey = async (keyCode?: string) => {
    setActionBusy('START');
    setFeedback(null);
    setOrbPulse((n) => n + 1);
    try {
      const res = await authorizedFetch('/api/bot/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(keyCode ? { keyCode } : {}),
      });
      const data = await res.json();
      if (!res.ok) {
        if (!keyCode && res.status !== 401) {
          setIsKeyModalOpen(true);
        }
        throw new Error(data.error || 'Failed to start bot');
      }
      setSnapshot(data.state);
      setFeedback({ type: 'success', text: 'Worker started.' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Start failed';
      setFeedback({ type: 'error', text: msg });
      if (keyCode) throw err;
    } finally {
      setActionBusy(null);
    }
  };

  const handleStartButtonClick = () => {
    if (activeKey && activeKey.status === 'ACTIVE' && remainingSeconds > 0) {
      void handleStartWithKey();
    } else {
      setIsKeyModalOpen(true);
    }
  };

  const handleSendConsoleInput = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = consoleInput.trim();
    if (!cmd || sendingCmd) return;

    setSendingCmd(true);
    setConsoleInput('');
    setOrbPulse((n) => n + 1);
    setCmdHistory((prev) => [cmd, ...prev.filter((c) => c !== cmd).slice(0, 29)]);
    setHistoryIdx(-1);

    try {
      const res = await authorizedFetch('/api/bot/console', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ command: cmd }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Console command failed');
      }
      if (data.cleared) {
        setLogs([]);
      }
      if (data.state) {
        setSnapshot(data.state);
      }
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Command failed' });
    } finally {
      setSendingCmd(false);
    }
  };

  const executeStop = async () => {
    setPendingWarningAction(null);
    setActionBusy('STOP');
    setFeedback(null);
    try {
      const res = await authorizedFetch('/api/bot/stop', {
        method: 'POST',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Stop failed');
      setSnapshot(data.state);
      setRemainingSeconds(0);
      setFeedback({ type: 'success', text: 'Bot stopped. Access key expired.' });
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Stop failed' });
    } finally {
      setActionBusy(null);
    }
  };

  const executeRestart = async () => {
    setPendingWarningAction(null);
    setActionBusy('RESTART');
    setFeedback(null);
    try {
      const res = await authorizedFetch('/api/bot/restart', {
        method: 'POST',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Restart failed');
      setSnapshot(data.state);
      setRemainingSeconds(0);
      setFeedback({ type: 'success', text: 'Key expired. Enter a new access key to restart.' });
      setIsKeyModalOpen(true);
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Restart failed' });
    } finally {
      setActionBusy(null);
    }
  };

  const handleClearLogs = async () => {
    await authorizedFetch('/api/bot/clear-logs', {
      method: 'POST',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    setLogs([]);
  };

  const handleCopyLogs = async () => {
    const text = logs
      .map((l) => {
        const cleanMsg = l.message.replace(/\x1b\[[0-9;]*m/g, '');
        return `[${formatLogTime(l.createdAt)}] [${l.level}] ${cleanMsg}`;
      })
      .join('\n');
    await navigator.clipboard.writeText(text || 'No logs available.');
    setCopiedLogs(true);
    window.setTimeout(() => setCopiedLogs(false), 1800);
  };

  const handleSpinWheelClick = () => {
    if (window.AbitAndroidBridge?.isAndroidApp?.()) {
      if (!window.AbitAndroidBridge.hasOverlayPermission()) {
        setFeedback({
          type: 'success',
          text: 'Allow "Display over other apps" permission, then tap ABIT BOTS wheel again.',
        });
        window.AbitAndroidBridge.requestOverlayPermission();
        return;
      }
      window.AbitAndroidBridge.minimizeToWheel();
      return;
    }
    setIsWheelMinimized(true);
  };

  const botStatus = snapshot?.botStatus || 'STOPPED';
  const activeKey = snapshot?.accessKey;
  const activePkg = snapshot?.activePackage;

  const statusColorClass =
    botStatus === 'RUNNING'
      ? 'text-emerald-300 border-emerald-400/50 bg-emerald-500/15'
      : botStatus === 'STARTING' || botStatus === 'STOPPING'
      ? 'text-amber-300 border-amber-400/50 bg-amber-500/15'
      : botStatus === 'EXPIRED' || botStatus === 'ERROR'
      ? 'text-red-300 border-red-400/50 bg-red-500/15'
      : 'text-slate-300 border-slate-700 bg-slate-900/90';

  if (isWheelMinimized) {
    const cornerClass =
      wheelCorner === 'br'
        ? 'bottom-5 right-5'
        : wheelCorner === 'bl'
        ? 'bottom-5 left-5'
        : wheelCorner === 'tr'
        ? 'top-5 right-5'
        : 'top-5 left-5';

    const cycleCorner = () => {
      setWheelCorner((prev) =>
        prev === 'br' ? 'bl' : prev === 'bl' ? 'tl' : prev === 'tl' ? 'tr' : 'br'
      );
    };

    const isRunningOrStarting = botStatus === 'RUNNING' || botStatus === 'STARTING';
    const floatingStatusLabel =
      botStatus === 'RUNNING'
        ? 'Running'
        : botStatus === 'STARTING'
        ? 'Starting'
        : 'Ready';

    if (floatingOrbOnly) {
      return (
        <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] flex items-center justify-center p-6">
          <div className={`fixed ${cornerClass} z-50 flex flex-col items-center gap-1.5 select-none`}>
            <div className="relative">
              <button
                type="button"
                onClick={() => setFloatingOrbOnly(false)}
                title="Expand ABIT BOSS Floating Console"
                className="relative w-16 h-16 rounded-full p-1 rgb-border-animated rgb-glow-cyan flex items-center justify-center active:scale-95 transition-transform"
              >
                <div className="w-full h-full rounded-full bg-[#060914] flex flex-col items-center justify-center relative overflow-hidden">
                  <SpinWheelArt size="lg" />
                  <span className="absolute inset-0 flex items-center justify-center text-[8px] font-display font-extrabold tracking-tight text-white bg-black/60 rounded-full w-9 h-9 m-auto border border-cyan-400/60 leading-tight text-center">
                    ABIT
                  </span>
                </div>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFloatingOrbOnly(false);
                  setIsWheelMinimized(false);
                }}
                aria-label="Close Floating Overlay"
                className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-red-600 border border-red-300 text-white flex items-center justify-center shadow-lg hover:bg-red-500"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] flex items-center justify-center p-4">
        <div
          className={`fixed ${cornerClass} z-50 w-[345px] max-w-[94vw] rounded-2xl bg-[#0d1726]/95 border border-slate-700/80 shadow-[0_18px_45px_rgba(0,0,0,0.75)] backdrop-blur-md overflow-hidden flex flex-col`}
        >
          {/* Floating Window Header matching reference overlay */}
          <div className="px-3 py-2.5 bg-[#121f33] border-b border-slate-700/70 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={cycleCorner}
              title="Move floating window corner"
              className="flex items-center gap-1.5 min-w-0 text-left hover:opacity-90"
            >
              <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  isRunningOrStarting ? 'bg-emerald-400' : 'bg-cyan-400'
                }`}
              />
              <span className="text-xs font-display font-semibold text-white truncate">
                ABIT BOSS · {floatingStatusLabel}
              </span>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  if (isRunningOrStarting) {
                    setPendingWarningAction('STOP');
                  } else {
                    handleStartButtonClick();
                  }
                }}
                className={`h-7 px-3 rounded-full text-[11px] font-bold tracking-wide transition-colors ${
                  isRunningOrStarting
                    ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                    : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                }`}
              >
                {isRunningOrStarting ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                onClick={() => setFloatingOrbOnly(true)}
                aria-label="Minimize floating console"
                title="Minimize to bubble"
                className="w-7 h-7 rounded-full bg-slate-800 border border-slate-600/80 text-slate-200 hover:text-white flex items-center justify-center"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setIsWheelMinimized(false)}
                aria-label="Return to full dashboard"
                title="Close floating console"
                className="w-7 h-7 rounded-full bg-slate-800 border border-slate-600/80 text-slate-200 hover:text-red-300 flex items-center justify-center"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Floating Dark Terminal Output */}
          <div className="relative h-60 bg-[#05080f] overflow-y-auto cyber-scroll p-3 font-mono text-[11px] leading-[1.45] space-y-0.5">
            {logs.length === 0 ? (
              <p className="text-emerald-400">
                Terminal Ready - <span className="text-slate-300">Tap ON or START.</span>
              </p>
            ) : (
              logs.slice(-60).map((entry) => (
                <div
                  key={entry.id}
                  className={
                    entry.level === 'STDERR' || entry.level === 'ERROR'
                      ? 'text-red-400 break-words'
                      : entry.level === 'STDOUT'
                      ? 'text-emerald-300 whitespace-pre-wrap break-words'
                      : 'text-cyan-300 break-words'
                  }
                >
                  {renderAnsiText(entry.message, 'text-emerald-300')}
                </div>
              ))
            )}
          </div>

          {/* Floating Command Bar */}
          <form
            onSubmit={handleSendConsoleInput}
            className="px-2.5 py-2 bg-[#0d1726] border-t border-slate-700/70 flex items-center gap-2"
          >
            <span className="font-mono text-xs font-bold text-slate-400 shrink-0">&gt;</span>
            <input
              type="text"
              value={consoleInput}
              onChange={(e) => setConsoleInput(e.target.value)}
              placeholder="Enter command..."
              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-[#05080f] border border-slate-700 text-xs font-mono text-white placeholder-slate-500 focus:outline-none focus:border-emerald-400"
            />
            <button
              type="submit"
              disabled={!consoleInput.trim() || sendingCmd}
              className="h-8 px-3.5 rounded-lg bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-bold text-xs disabled:opacity-45 shrink-0"
            >
              Send
            </button>
          </form>
        </div>

        <AccessKeyModal
          isOpen={isKeyModalOpen}
          existingActiveKey={
            activeKey && activeKey.status === 'ACTIVE'
              ? {
                  keyCode: activeKey.keyCode,
                  durationLabel: activeKey.durationLabel,
                  remainingSeconds,
                }
              : null
          }
          userEmail={user.email || 'user@abit.guild'}
          onClose={() => setIsKeyModalOpen(false)}
          onSubmitKey={handleStartWithKey}
        />
      </div>
    );
  }

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] flex items-center justify-center sm:p-4">
      {/* Subtle Ambient Cyber Backdrop on desktop */}
      <img
        src="/src/assets/images/cyber_command_backdrop_1796999867128.jpg"
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        className="hidden sm:block absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
      />
      <div className="hidden sm:block absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,#03050c_78%)] pointer-events-none" />

      {/* Phone-Ratio 9:16 Zero-Scroll Console Deck */}
      <div className="relative z-10 w-full h-full sm:max-w-[440px] sm:h-[min(95dvh,860px)] sm:p-[1.5px] sm:rounded-[26px] sm:rgb-border-animated sm:shadow-[0_0_50px_-10px_rgba(6,182,212,0.45)]">
        <div className="w-full h-full bg-[#060914] sm:rounded-[24.5px] flex flex-col overflow-hidden px-3.5 py-3 gap-2.5">
          {/* 1. Compact Header */}
          <header className="shrink-0 flex items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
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
                <h1 className="font-display text-sm font-bold tracking-wide text-white truncate">
                  ABIT BOSS · GUILD BOTS
                </h1>
                <p className="text-[11px] text-slate-400 truncate">
                  {user.displayName} · {user.email}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={onOpenAdmin}
                className="h-8 px-2.5 rounded-lg bg-purple-500/15 border border-purple-400/40 text-purple-200 text-xs font-medium hover:bg-purple-500/25 transition-colors flex items-center gap-1"
              >
                <Shield className="w-3.5 h-3.5" />
                <span>Admin</span>
              </button>
              <button
                type="button"
                onClick={onLogout}
                aria-label="Sign Out"
                title="Sign Out"
                className="h-8 w-8 rounded-lg bg-slate-900 border border-slate-700 text-slate-300 hover:text-red-300 hover:border-red-500/40 transition-colors flex items-center justify-center"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          </header>

          {/* 2. Compact RGB Cyber Status & Countdown HUD */}
          <section className="shrink-0 p-[1px] rounded-xl rgb-border-animated">
            <div className="bg-[#090E1D] rounded-[11px] px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex items-center gap-1.5 font-mono">
                  {wsConnected ? (
                    <>
                      <Wifi className="w-3.5 h-3.5 text-cyan-400" />
                      <span className="text-cyan-300">LIVE SYNC</span>
                    </>
                  ) : (
                    <>
                      <WifiOff className="w-3.5 h-3.5 text-red-400" />
                      <span className="text-red-300">RECONNECTING</span>
                    </>
                  )}
                </span>

                <span className="flex items-center gap-1.5 font-mono text-slate-300 truncate">
                  <PackageCheck className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                  <span className="truncate">
                    {activePkg ? `${activePkg.filename} · ${activePkg.versionLabel}` : 'No ZIP Active'}
                  </span>
                </span>
              </div>

              <div className="pt-1.5 border-t border-slate-800/80 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[11px] font-mono font-bold ${statusColorClass}`}
                  >
                    {botStatus === 'RUNNING' && (
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    )}
                    <span>{botStatus}</span>
                  </span>
                  <span className="text-[11px] font-mono text-slate-400">
                    {snapshot?.pid ? `PID ${snapshot.pid}` : 'IDLE'}
                  </span>
                  {botStatus === 'RUNNING' && (
                    <span
                      title="Runs on backend even if you go back or close browser"
                      className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/40 text-[9px] font-mono text-cyan-200"
                    >
                      BG ON
                    </span>
                  )}
                </div>

                <div className="text-right">
                  <div className="font-mono text-lg font-bold leading-none text-cyan-300 drop-shadow-[0_0_8px_rgba(34,211,238,0.45)]">
                    {activeKey?.status === 'ACTIVE' ? formatDurationHMS(remainingSeconds) : '00:00:00'}
                  </div>
                  <p className="text-[10px] font-mono text-slate-400 mt-0.5 flex items-center justify-end gap-1">
                    <KeyRound className="w-2.5 h-2.5 text-purple-400" />
                    <span>{activeKey?.keyCode || 'NO ACTIVE KEY'}</span>
                  </p>
                </div>
              </div>
            </div>
          </section>

          {/* Compact inline warning / toast (only when present) */}
          {!loading && !activePkg && (
            <div className="shrink-0 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/40 flex items-center justify-between gap-2 text-[11px] text-amber-200">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span className="truncate">Upload bot ZIP package in Admin</span>
              </div>
              <button
                type="button"
                onClick={onOpenAdmin}
                className="text-amber-300 font-semibold underline shrink-0"
              >
                Upload
              </button>
            </div>
          )}

          {feedback && (
            <div
              className={`shrink-0 px-3 py-1.5 rounded-lg border text-[11px] flex items-center justify-between gap-2 ${
                feedback.type === 'error'
                  ? 'bg-red-500/10 border-red-500/40 text-red-200'
                  : 'bg-cyan-500/10 border-cyan-500/40 text-cyan-100'
              }`}
            >
              <span className="truncate">{feedback.text}</span>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="underline shrink-0 opacity-80"
              >
                ×
              </button>
            </div>
          )}

          {/* 3. Futuristic Termux Live Console (fills middle flex space, internal scroll only) */}
          <section className="flex-1 min-h-0 p-[1.5px] rounded-2xl rgb-border-animated rgb-glow-cyan">
            <div className="w-full h-full bg-[#020408] rounded-[14.5px] flex flex-col overflow-hidden">
              {/* Termux Window Bar */}
              <div className="shrink-0 px-3 py-2 bg-[#080E1C] border-b border-cyan-500/20 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <TerminalIcon className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <span className="font-mono text-[11px] text-cyan-200 truncate">
                    termux://abit
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleSpinWheelClick}
                    title="Minimize to Floating ABIT BOTS Spin Wheel"
                    className="px-2 py-1 rounded bg-gradient-to-r from-cyan-500/20 via-purple-500/20 to-red-500/20 border border-cyan-400/50 text-[10px] font-display font-bold text-cyan-100 hover:border-cyan-300 flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    <SpinWheelArt size="sm" />
                    <span>ABIT BOTS</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyLogs}
                    className="px-2 py-1 rounded bg-slate-900/90 border border-slate-700/80 text-[10px] font-mono text-slate-300 hover:text-white flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    {copiedLogs ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedLogs ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearLogs}
                    className="px-2 py-1 rounded bg-slate-900/90 border border-slate-700/80 text-[10px] font-mono text-slate-300 hover:text-red-300 flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Clear</span>
                  </button>
                </div>
              </div>

              {/* Terminal Stream Body with 3D Morphing Cyber Orb Backdrop */}
              <div className="relative flex-1 min-h-0 overflow-hidden bg-[#02050d]">
                <CyberOrbCanvas botStatus={botStatus} pulseNonce={orbPulse} />
                <div
                  aria-hidden="true"
                  className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(2,5,13,0.42)_0%,rgba(2,5,13,0.72)_78%)] pointer-events-none"
                />
                <div className="relative z-10 h-full w-full overflow-y-auto overflow-x-auto cyber-scroll p-3 font-mono text-[10.5px] sm:text-[11px] leading-[1.45] space-y-0.5 [text-shadow:0_1px_3px_rgba(0,0,0,0.95)]">
                  {logs.length === 0 ? (
                    <div className="space-y-1.5 text-slate-200">
                      <p className="text-cyan-300 font-semibold">~/abit-ffyt $ ./worker --ready</p>
                      <p className="text-emerald-300 font-medium">
                        [READY] Isolated Termux worker standby.
                      </p>
                      <p className="text-slate-300">
                        Tap START below to launch or type help in the prompt bar.
                      </p>
                    </div>
                  ) : (
                    logs.map((entry) => {
                      if (entry.level === 'STDOUT') {
                        return (
                          <div key={entry.id} className="whitespace-pre text-emerald-200">
                            {renderAnsiText(entry.message, 'text-emerald-200')}
                          </div>
                        );
                      }

                      const colorClass =
                        entry.level === 'STDERR' || entry.level === 'ERROR'
                          ? 'text-red-300'
                          : entry.level === 'INFO'
                          ? 'text-amber-200'
                          : 'text-cyan-200';

                      return (
                        <div key={entry.id} className="flex items-start gap-1.5 break-words">
                          <span className="text-slate-400 shrink-0">
                            {formatLogTime(entry.createdAt)}
                          </span>
                          <span className="text-purple-300 shrink-0">[{entry.level}]</span>
                          <span className={colorClass}>{entry.message}</span>
                        </div>
                      );
                    })
                  )}

                  <div className="pt-1 flex items-center gap-1.5 text-cyan-300">
                    <span>{botStatus === 'RUNNING' ? '[bot-stdin] >' : '~/abit-ffyt $'}</span>
                    <span className="terminal-cursor" aria-hidden="true" />
                  </div>
                  <div ref={terminalEndRef} />
                </div>
              </div>

              {/* Interactive Termux Input Prompt Bar */}
              <form
                onSubmit={handleSendConsoleInput}
                className="shrink-0 px-2.5 py-2 bg-[#070B17] border-t border-cyan-500/25 flex items-center gap-2"
              >
                <span className="font-mono text-xs font-bold text-emerald-400 shrink-0">
                  {botStatus === 'RUNNING' ? '>' : '$'}
                </span>
                <input
                  type="text"
                  value={consoleInput}
                  onChange={(e) => setConsoleInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
                      e.preventDefault();
                      const next = Math.min(historyIdx + 1, cmdHistory.length - 1);
                      setHistoryIdx(next);
                      setConsoleInput(cmdHistory[next] || '');
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      if (historyIdx <= 0) {
                        setHistoryIdx(-1);
                        setConsoleInput('');
                      } else {
                        const next = historyIdx - 1;
                        setHistoryIdx(next);
                        setConsoleInput(cmdHistory[next] || '');
                      }
                    }
                  }}
                  placeholder={
                    botStatus === 'RUNNING'
                      ? 'Send input / command to bot (1, 2, 3, Guild ID)...'
                      : 'Type help, status, ls, start, clear...'
                  }
                  className="flex-1 min-w-0 bg-transparent text-xs font-mono text-white placeholder-slate-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!consoleInput.trim() || sendingCmd}
                  aria-label="Send console command"
                  className="h-7 px-2.5 rounded-lg bg-cyan-500/20 border border-cyan-400/50 text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-40 flex items-center gap-1 text-[11px] font-mono shrink-0"
                >
                  <SendHorizontal className="w-3 h-3" />
                  <span>Send</span>
                </button>
              </form>
            </div>
          </section>

          {/* 4. Bottom Thumb-Zone RGB Action Buttons (START / STOP / RESTART) */}
          <footer className="shrink-0 grid grid-cols-3 gap-2.5 pt-0.5">
            <div className="p-[1.5px] rounded-xl rgb-border-animated rgb-glow-cyan">
              <button
                type="button"
                disabled={actionBusy !== null || botStatus === 'RUNNING' || botStatus === 'STARTING'}
                onClick={handleStartButtonClick}
                className="w-full h-12 rounded-[10.5px] bg-[#070C1A] hover:bg-[#0D1830] active:scale-[0.98] transition-all flex items-center justify-center gap-1.5 text-white font-display font-bold text-xs tracking-wider disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Play className="w-4 h-4 text-cyan-400" />
                <span>{actionBusy === 'START' ? '...' : 'START'}</span>
              </button>
            </div>

            <div className="p-[1.5px] rounded-xl bg-gradient-to-r from-red-500 via-rose-500 to-purple-500 rgb-glow-red">
              <button
                type="button"
                disabled={actionBusy !== null || (botStatus !== 'RUNNING' && botStatus !== 'STARTING')}
                onClick={() => setPendingWarningAction('STOP')}
                className="w-full h-12 rounded-[10.5px] bg-[#070C1A] hover:bg-[#1E0B14] active:scale-[0.98] transition-all flex items-center justify-center gap-1.5 text-white font-display font-bold text-xs tracking-wider disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Square className="w-4 h-4 text-red-400" />
                <span>{actionBusy === 'STOP' ? '...' : 'STOP'}</span>
              </button>
            </div>

            <div className="p-[1.5px] rounded-xl bg-gradient-to-r from-purple-500 via-cyan-400 to-purple-500 rgb-glow-purple">
              <button
                type="button"
                disabled={actionBusy !== null || !activeKey || activeKey.status !== 'ACTIVE' || remainingSeconds <= 0}
                onClick={() => setPendingWarningAction('RESTART')}
                className="w-full h-12 rounded-[10.5px] bg-[#070C1A] hover:bg-[#140D29] active:scale-[0.98] transition-all flex items-center justify-center gap-1.5 text-white font-display font-bold text-xs tracking-wider disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCw
                  className={`w-4 h-4 text-purple-400 ${actionBusy === 'RESTART' ? 'animate-spin' : ''}`}
                />
                <span>{actionBusy === 'RESTART' ? '...' : 'RESTART'}</span>
              </button>
            </div>
          </footer>
        </div>
      </div>

      {/* Stop / Restart Key Expiration Risk Warning Modal */}
      {pendingWarningAction && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="key-expire-warning-title"
        >
          <div className="w-full max-w-sm p-[1.5px] rounded-2xl bg-gradient-to-r from-red-500 via-amber-500 to-red-500 rgb-glow-red">
            <div className="bg-[#090E1D] rounded-[15px] p-5 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-red-500/15 border border-red-500/40 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-red-400" />
                </div>
                <div>
                  <h2
                    id="key-expire-warning-title"
                    className="font-display text-base font-bold text-white"
                  >
                    {pendingWarningAction === 'STOP' ? 'Stop Bot Warning' : 'Restart Bot Warning'}
                  </h2>
                  <p className="text-[11px] font-mono text-amber-300 mt-0.5">
                    KEY EXPIRATION NOTICE
                  </p>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/35 text-xs text-slate-200 leading-relaxed space-y-2">
                <p>
                  If you {pendingWarningAction === 'STOP' ? 'stop' : 'restart'} now, your current{' '}
                  <span className="font-semibold text-red-300">access key will expire immediately</span>.
                </p>
                <p>
                  To start the bot again, you will need to{' '}
                  <span className="font-semibold text-white">buy a new access key</span>. Proceed at your own risk.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setPendingWarningAction(null)}
                  className="py-2.5 px-4 rounded-xl bg-slate-900 border border-slate-700 text-slate-200 font-semibold text-xs hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (pendingWarningAction === 'STOP') {
                      void executeStop();
                    } else {
                      void executeRestart();
                    }
                  }}
                  className="py-2.5 px-4 rounded-xl bg-gradient-to-r from-red-600 to-rose-500 text-white font-semibold text-xs hover:opacity-95 transition-opacity"
                >
                  Confirm
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <AccessKeyModal
        isOpen={isKeyModalOpen}
        existingActiveKey={
          activeKey && activeKey.status === 'ACTIVE'
            ? {
                keyCode: activeKey.keyCode,
                durationLabel: activeKey.durationLabel,
                remainingSeconds,
              }
            : null
        }
        userEmail={user.email || 'user@abit.guild'}
        onClose={() => setIsKeyModalOpen(false)}
        onSubmitKey={handleStartWithKey}
      />
    </div>
  );
};
