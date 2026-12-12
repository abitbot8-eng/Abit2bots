/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  auth,
  clearPersistentSessionToken,
  exchangeFirebaseForPersistentSession,
  extractFirebaseEmail,
  getRedirectResult,
  GoogleAuthProvider,
  readPersistentSessionToken,
  savePersistentSessionToken,
  signInWithCredential,
  signOut,
  syncUserProfileToFirestore,
  testConnection,
} from './firebase';
import type { AppUser } from './types';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthScreen } from './components/AuthScreen';
import { UserDashboard } from './components/UserDashboard';
import { AdminPanel } from './components/AdminPanel';
import { SplashScreen } from './components/SplashScreen';
import { ApkGoogleAuthScreen } from './components/ApkGoogleAuthScreen';

type ViewMode = 'dashboard' | 'admin';

function toAppUserFromFirebase(fbUser: FirebaseUser): AppUser {
  const email = extractFirebaseEmail(fbUser);
  return {
    uid: fbUser.uid,
    email,
    displayName: fbUser.displayName || email.split('@')[0] || 'Guild Operator',
    photoURL: fbUser.photoURL,
    provider: 'google',
    getToken: () => fbUser.getIdToken(),
  };
}

export default function App() {
  const searchParams = new URLSearchParams(window.location.search);
  const isApkGoogleAuthMode = searchParams.get('apk_google_auth') === '1';
  const apkAuthTarget: 'user' | 'admin' =
    searchParams.get('target') === 'admin' ? 'admin' : 'user';

  const [showSplash, setShowSplash] = useState<boolean>(
    () => !isApkGoogleAuthMode && !window.AbitAndroidBridge?.isAndroidApp?.()
  );
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<AppUser | null>(null);
  const [authRedirectError, setAuthRedirectError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    window.location.hash === '#admin' ? 'admin' : 'dashboard'
  );

  const navigateView = (next: ViewMode) => {
    setViewMode(next);
    try {
      if (next === 'admin') {
        if (window.location.hash !== '#admin') {
          window.history.pushState({ viewMode: 'admin' }, '', '#admin');
        }
      } else if (window.location.hash === '#admin') {
        window.history.pushState({ viewMode: 'dashboard' }, '', window.location.pathname + window.location.search);
      }
    } catch {
      // ignore history errors
    }
  };

  useEffect(() => {
    const onPopState = () => {
      setViewMode(window.location.hash === '#admin' ? 'admin' : 'dashboard');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (isApkGoogleAuthMode) {
      return;
    }

    let active = true;

    window.__abitApkGoogleAuth = async (accessToken, idToken, target, errorMessage, sessionToken) => {
      if (!active) return;
      if (errorMessage) {
        if (errorMessage !== 'Cancelled') {
          setAuthRedirectError(errorMessage);
        }
        return;
      }

      if (sessionToken) {
        savePersistentSessionToken(sessionToken);
      }

      if (accessToken || idToken) {
        try {
          const cred = GoogleAuthProvider.credential(idToken || null, accessToken || null);
          const result = await signInWithCredential(auth, cred);
          if (!active) return;
          if (result.user) {
            await exchangeFirebaseForPersistentSession(result.user);
            setUser(toAppUserFromFirebase(result.user));
            setAuthRedirectError(null);
            if (target === 'admin') {
              sessionStorage.removeItem('abit_admin_logged_out');
              navigateView('admin');
            }
            return;
          }
        } catch {
          // Fall through to persistent sessionToken restore if Firebase WebView credential fails
        }
      }

      if (sessionToken) {
        try {
          const res = await fetch('/api/auth/session', {
            credentials: 'include',
            headers: { Authorization: `Bearer ${sessionToken}` },
          });
          if (res.ok) {
            const data = await res.json();
            if (active && data.authenticated && data.user) {
              setUser({
                uid: data.user.uid,
                email: data.user.email,
                displayName: data.user.displayName,
                photoURL: data.user.photoURL,
                provider: 'google',
                getToken: async () => readPersistentSessionToken() || sessionToken,
              });
              setAuthRedirectError(null);
              if (target === 'admin') {
                sessionStorage.removeItem('abit_admin_logged_out');
                navigateView('admin');
              }
              return;
            }
          }
        } catch {
          // ignore
        }
      }

      setAuthRedirectError('Google sign-in could not be verified. Please try again.');
    };

    if (window.__abitPendingApkAuth) {
      const pending = window.__abitPendingApkAuth;
      delete window.__abitPendingApkAuth;
      void window.__abitApkGoogleAuth(...pending);
    }

    const bootstrapSession = async () => {
      try {
        await auth.authStateReady().catch(() => null);
        const redirectRes = await getRedirectResult(auth);
        if (active && redirectRes?.user) {
          await exchangeFirebaseForPersistentSession(redirectRes.user);
          setUser(toAppUserFromFirebase(redirectRes.user));
          setAuthRedirectError(null);
        }
      } catch (err) {
        if (active) {
          const msg = err instanceof Error ? err.message : 'Google sign-in redirect failed.';
          setAuthRedirectError(msg);
        }
      }

      if (auth.currentUser) {
        void exchangeFirebaseForPersistentSession(auth.currentUser);
      } else {
        try {
          const savedToken = readPersistentSessionToken();
          const res = await fetch('/api/auth/session', {
            credentials: 'include',
            headers: savedToken ? { Authorization: `Bearer ${savedToken}` } : undefined,
          });
          if (res.ok) {
            const data = await res.json();
            if (active && data.authenticated && data.user && data.token) {
              const restoredToken: string = data.token;
              savePersistentSessionToken(restoredToken);
              setUser({
                uid: data.user.uid,
                email: data.user.email,
                displayName: data.user.displayName,
                photoURL: data.user.photoURL,
                provider: data.user.provider === 'google' ? 'google' : 'password',
                getToken: async () => readPersistentSessionToken() || restoredToken,
              });
            }
          }
        } catch {
          // Ignore backend restore error
        }
      }
      if (active) setAuthReady(true);
    };

    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      if (!active) return;
      if (fbUser) {
        setUser(toAppUserFromFirebase(fbUser));
        setAuthReady(true);
        void exchangeFirebaseForPersistentSession(fbUser);
        void testConnection();
        void syncUserProfileToFirestore(fbUser).catch((err) => {
          console.error('Profile sync warning:', err);
        });
      }
    });

    void bootstrapSession();

    return () => {
      active = false;
      delete window.__abitApkGoogleAuth;
      unsubscribe();
    };
  }, [isApkGoogleAuthMode]);

  const handleLogout = async () => {
    clearPersistentSessionToken();
    try {
      await signOut(auth);
    } catch {
      // Ignore Firebase signOut errors
    }
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
    } catch {
      // Ignore logout network error
    }
    setUser(null);
  };

  if (isApkGoogleAuthMode) {
    return (
      <ErrorBoundary>
        <ApkGoogleAuthScreen target={apkAuthTarget} />
      </ErrorBoundary>
    );
  }

  if (!authReady) {
    return (
      <>
        {showSplash && <SplashScreen onDone={() => setShowSplash(false)} />}
        <div className="h-[100dvh] bg-[#03050c] text-slate-200 flex items-center justify-center p-6">
          <div className="flex flex-col items-center gap-3">
            <div className="w-8 h-8 rounded-full border-2 border-cyan-400 border-t-transparent animate-spin" />
            <p className="text-xs font-mono text-slate-400">Initializing ABIT BOSS...</p>
          </div>
        </div>
      </>
    );
  }

  if (viewMode === 'admin') {
    return (
      <ErrorBoundary>
        {showSplash && <SplashScreen onDone={() => setShowSplash(false)} />}
        <AdminPanel onBackToUser={() => navigateView('dashboard')} />
      </ErrorBoundary>
    );
  }

  if (!user) {
    return (
      <ErrorBoundary>
        {showSplash && <SplashScreen onDone={() => setShowSplash(false)} />}
        <AuthScreen
          onOpenAdmin={() => navigateView('admin')}
          initialError={authRedirectError}
          onEmailAuthSuccess={(appUser) => {
            setAuthRedirectError(null);
            setUser(appUser);
          }}
          onGoogleAuthSuccess={(fbUser) => {
            setAuthRedirectError(null);
            setUser(toAppUserFromFirebase(fbUser));
          }}
        />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      {showSplash && <SplashScreen onDone={() => setShowSplash(false)} />}
      <UserDashboard
        user={user}
        onOpenAdmin={() => navigateView('admin')}
        onLogout={handleLogout}
      />
    </ErrorBoundary>
  );
}
