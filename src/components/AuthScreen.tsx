import React, { useState } from 'react';
import {
  Lock,
  Mail,
  User as UserIcon,
  Shield,
  ArrowRight,
  KeyRound,
  AlertCircle,
  CheckCircle2,
  ExternalLink,
} from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  auth,
  googleProvider,
  savePersistentSessionToken,
  signInWithPopup,
  signInWithRedirect,
} from '../firebase';
import type { AppUser } from '../types';

type AuthMode = 'login' | 'register' | 'reset';

interface AuthScreenProps {
  onOpenAdmin: () => void;
  onEmailAuthSuccess: (user: AppUser) => void;
  onGoogleAuthSuccess: (fbUser: FirebaseUser) => void;
  initialError?: string | null;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  onOpenAdmin,
  onEmailAuthSuccess,
  onGoogleAuthSuccess,
  initialError = null,
}) => {
  const [mode, setMode] = useState<AuthMode>('login');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [notice, setNotice] = useState<string | null>(null);
  const [showGoogleFallback, setShowGoogleFallback] = useState(false);

  const mapFirebaseAuthError = (err: unknown): string => {
    const code = (err as { code?: string })?.code || '';
    switch (code) {
      case 'auth/popup-blocked':
        setShowGoogleFallback(true);
        return 'Popup blocked. Allow popups or tap Redirect Login below to open accounts.google.com.';
      case 'auth/popup-closed-by-user':
        setShowGoogleFallback(true);
        return 'Google sign-in window closed before choosing an account. Try again or tap Redirect Login.';
      case 'auth/cancelled-popup-request':
        return 'Google sign-in window is already open.';
      case 'auth/network-request-failed':
        setShowGoogleFallback(true);
        return 'Network check blocked Firebase popup. Tap Redirect Login below to open accounts.google.com directly, or check your internet/VPN.';
      case 'auth/unauthorized-domain':
        setShowGoogleFallback(true);
        return `Domain "${window.location.hostname}" is not authorized in Firebase Console.`;
      case 'auth/operation-not-supported-in-this-environment':
      case 'auth/internal-error':
        setShowGoogleFallback(true);
        return 'Browser blocked embedded Google popup. Tap Redirect Login or Open in New Tab.';
      default:
        return err instanceof Error ? err.message : 'Google authentication failed.';
    }
  };

  const handleGooglePopupSignIn = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setShowGoogleFallback(false);
    try {
      try {
        const result = await signInWithPopup(auth, googleProvider);
        if (result.user) {
          onGoogleAuthSuccess(result.user);
          return;
        }
      } catch (firstErr) {
        const code = (firstErr as { code?: string })?.code || '';
        const inIframe = window.self !== window.top;
        if (code === 'auth/network-request-failed') {
          await new Promise((r) => setTimeout(r, 450));
          try {
            const retryRes = await signInWithPopup(auth, googleProvider);
            if (retryRes.user) {
              onGoogleAuthSuccess(retryRes.user);
              return;
            }
          } catch (retryErr) {
            if (!inIframe) {
              await signInWithRedirect(auth, googleProvider);
              return;
            }
            throw retryErr;
          }
        }
        if (
          !inIframe &&
          (code === 'auth/popup-blocked' ||
            code === 'auth/operation-not-supported-in-this-environment')
        ) {
          await signInWithRedirect(auth, googleProvider);
          return;
        }
        throw firstErr;
      }
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGoogleSignIn = async () => {
    if (window.AbitAndroidBridge?.startGoogleSignIn) {
      setError(null);
      setNotice('Opening your phone Gmail account picker...');
      window.AbitAndroidBridge.startGoogleSignIn('user');
      return;
    }
    await handleGooglePopupSignIn();
  };

  const handleGoogleRedirectFallback = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithRedirect(auth, googleProvider);
    } catch (err) {
      setError(mapFirebaseAuthError(err));
      setBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    if (!email.trim()) {
      setError('Please enter your email address.');
      return;
    }

    setBusy(true);
    try {
      if (mode === 'login') {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({ email: email.trim(), password }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Login failed');
        const token: string = data.token;
        savePersistentSessionToken(token);
        onEmailAuthSuccess({
          uid: data.user.uid,
          email: data.user.email,
          displayName: data.user.displayName,
          photoURL: data.user.photoURL,
          provider: 'password',
          getToken: async () => token,
        });
      } else if (mode === 'register') {
        if (!displayName.trim()) throw new Error('Enter operator name.');
        if (password.length < 6) throw new Error('Password must be 6+ characters.');
        if (password !== confirmPassword) throw new Error('Passwords do not match.');
        const res = await fetch('/api/auth/register', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({
            displayName: displayName.trim(),
            email: email.trim(),
            password,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Registration failed');
        const token: string = data.token;
        savePersistentSessionToken(token);
        onEmailAuthSuccess({
          uid: data.user.uid,
          email: data.user.email,
          displayName: data.user.displayName,
          photoURL: data.user.photoURL,
          provider: 'password',
          getToken: async () => token,
        });
      } else {
        if (!recoveryCode.trim()) throw new Error('Enter admin-issued recovery code.');
        if (password.length < 6) throw new Error('New password must be 6+ characters.');
        const res = await fetch('/api/auth/reset-password', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({
            email: email.trim(),
            recoveryCode: recoveryCode.trim(),
            newPassword: password,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Password reset failed');
        setNotice('Password updated! Sign in with your new password.');
        setMode('login');
        setPassword('');
        setRecoveryCode('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-[#03050c] flex items-center justify-center sm:p-4">
      <img
        src="/src/assets/images/cyber_command_backdrop_1796999867128.jpg"
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        className="hidden sm:block absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none"
      />
      <div className="hidden sm:block absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,#03050c_78%)] pointer-events-none" />

      {/* Phone-Ratio 9:16 Auth Deck */}
      <div className="relative z-10 w-full h-full sm:max-w-[440px] sm:h-[min(95dvh,860px)] sm:p-[1.5px] sm:rounded-[26px] sm:rgb-border-animated sm:shadow-[0_0_50px_-10px_rgba(6,182,212,0.45)]">
        <div className="w-full h-full bg-[#060914] sm:rounded-[24.5px] flex flex-col justify-between overflow-y-auto cyber-scroll px-5 py-4 gap-4">
          {/* Header */}
          <header className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-800/80 shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-lg p-[1px] rgb-border-animated shrink-0">
                <img
                  src="/src/assets/images/abit_boss_logo_1797068239509.jpg"
                  alt="ABIT BOSS Logo"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover rounded-[7px] bg-black"
                />
              </div>
              <div>
                <h1 className="font-display text-sm font-bold text-white tracking-wide">
                  ABIT BOSS
                </h1>
                <p className="text-[11px] text-cyan-300">ABIT FFYT GUILD BOTS</p>
              </div>
            </div>

            <button
              type="button"
              onClick={onOpenAdmin}
              className="h-8 px-3 rounded-lg bg-purple-500/15 border border-purple-400/40 text-purple-200 text-xs font-medium hover:bg-purple-500/25 transition-colors flex items-center gap-1.5 shrink-0"
            >
              <Shield className="w-3.5 h-3.5" />
              <span>Admin</span>
            </button>
          </header>

          {/* Main Auth Form Card */}
          <div className="space-y-4 my-auto">
            <div className="grid grid-cols-3 gap-1 p-1 bg-[#03050c] border border-slate-800 rounded-xl">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                  setNotice(null);
                }}
                className={`py-2 rounded-lg text-xs font-medium transition-colors ${
                  mode === 'login'
                    ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/40'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Login
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                  setNotice(null);
                }}
                className={`py-2 rounded-lg text-xs font-medium transition-colors ${
                  mode === 'register'
                    ? 'bg-purple-500/20 text-purple-200 border border-purple-400/40'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Sign Up
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('reset');
                  setError(null);
                  setNotice(null);
                }}
                className={`py-2 rounded-lg text-xs font-medium transition-colors ${
                  mode === 'reset'
                    ? 'bg-red-500/20 text-red-200 border border-red-400/40'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Recovery
              </button>
            </div>

            {error && (
              <div className="p-2.5 rounded-lg bg-red-500/10 border border-red-500/40 text-red-200 text-xs space-y-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
                {showGoogleFallback && (
                  <div className="flex flex-wrap gap-2 pl-6">
                    <button
                      type="button"
                      onClick={handleGoogleRedirectFallback}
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

            {notice && (
              <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/40 text-emerald-200 text-xs flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{notice}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={handleGoogleSignIn}
                className="w-full py-2.5 px-4 rounded-xl bg-white text-slate-950 font-semibold text-sm hover:bg-slate-100 transition-colors flex items-center justify-center gap-2.5 disabled:opacity-50"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                  />
                </svg>
                <span>Continue with Google</span>
              </button>
              <p className="text-center text-[10px] text-slate-400">
                Sign in or instant sign up with Firebase Google Auth
              </p>
              {window.AbitAndroidBridge?.startGoogleSignIn && (
                <div className="text-center">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleGooglePopupSignIn}
                    className="text-[10px] text-cyan-300/80 hover:text-cyan-200 underline"
                  >
                    Or type Gmail manually inside app
                  </button>
                </div>
              )}
            </div>

            <div className="relative flex items-center">
              <div className="flex-grow border-t border-slate-800" />
              <span className="shrink mx-3 text-[11px] text-slate-500">or with email</span>
              <div className="flex-grow border-t border-slate-800" />
            </div>

            <form onSubmit={handleSubmit} className="space-y-3">
              {mode === 'register' && (
                <div className="relative">
                  <UserIcon className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Operator Name"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700/80 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                  />
                </div>
              )}

              <div className="relative">
                <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Email Address"
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700/80 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                />
              </div>

              {mode === 'reset' && (
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value.toUpperCase())}
                    placeholder="Recovery Code (ABIT-REC-...)"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700/80 text-sm font-mono text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                  />
                </div>
              )}

              <div className="relative">
                <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === 'reset' ? 'New Password' : 'Password'}
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700/80 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                />
              </div>

              {mode === 'register' && (
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Confirm Password"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl bg-[#03050c] border border-slate-700/80 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-500 via-purple-500 to-red-500 text-white font-semibold text-sm hover:opacity-95 transition-opacity flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <span>
                  {busy
                    ? 'Authenticating...'
                    : mode === 'login'
                    ? 'Sign In'
                    : mode === 'register'
                    ? 'Create Account'
                    : 'Reset Password'}
                </span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          </div>

          <footer className="text-center text-[11px] text-slate-500 pt-2 border-t border-slate-800/60 shrink-0">
            ABIT FFYT GUILD BOTS · Isolated Worker Console
          </footer>
        </div>
      </div>
    </div>
  );
};
