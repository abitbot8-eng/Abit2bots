import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2, RefreshCw } from 'lucide-react';
import type { User as FirebaseUser, UserCredential } from 'firebase/auth';
import {
  auth,
  exchangeFirebaseForPersistentSession,
  extractFirebaseEmail,
  getRedirectResult,
  GoogleAuthProvider,
  googleProvider,
  signInWithPopup,
  signInWithRedirect,
} from '../firebase';

interface ApkGoogleAuthScreenProps {
  target: 'user' | 'admin';
}

export const ApkGoogleAuthScreen: React.FC<ApkGoogleAuthScreenProps> = ({ target }) => {
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [existingUser, setExistingUser] = useState<FirebaseUser | null>(null);
  const [callbackDeepLink, setCallbackDeepLink] = useState<string | null>(null);
  const [callbackIntentLink, setCallbackIntentLink] = useState<string | null>(null);

  const finalizeAndReturnToApp = async (
    fbUser: FirebaseUser,
    cred?: ReturnType<typeof GoogleAuthProvider.credentialFromResult>
  ) => {
    const accessToken = cred?.accessToken || '';
    const idToken = cred?.idToken || '';
    const sessionToken = (await exchangeFirebaseForPersistentSession(fbUser)) || '';

    if (!accessToken && !idToken && !sessionToken) {
      throw new Error('Could not complete Google session. Please choose your account again.');
    }

    const params = new URLSearchParams();
    if (accessToken) params.set('access_token', accessToken);
    if (idToken) params.set('id_token', idToken);
    if (sessionToken) params.set('session_token', sessionToken);
    params.set('target', target);

    const query = params.toString();
    const deepLink = `abitbots://auth-callback?${query}`;
    const intentLink = `intent://auth-callback?${query}#Intent;scheme=abitbots;package=com.abitffyt.guildbots;end`;

    setCallbackDeepLink(deepLink);
    setCallbackIntentLink(intentLink);

    try {
      window.location.href = deepLink;
    } catch {
      window.location.href = intentLink;
    }
  };

  useEffect(() => {
    let active = true;
    const checkExistingOrRedirect = async () => {
      try {
        await auth.authStateReady().catch(() => null);
        const redirectResult: UserCredential | null = await getRedirectResult(auth).catch(() => null);
        if (!active) return;

        if (redirectResult?.user) {
          const cred = GoogleAuthProvider.credentialFromResult(redirectResult);
          await finalizeAndReturnToApp(redirectResult.user, cred);
          return;
        }

        if (auth.currentUser) {
          setExistingUser(auth.currentUser);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Google sign-in failed.');
        }
      } finally {
        if (active) setBusy(false);
      }
    };

    void checkExistingOrRedirect();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const handleChooseGoogleAccount = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const cred = GoogleAuthProvider.credentialFromResult(result);
      await finalizeAndReturnToApp(result.user, cred);
    } catch (popupErr) {
      const code = (popupErr as { code?: string })?.code || '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/operation-not-supported-in-this-environment' ||
        code === 'auth/network-request-failed' ||
        code === 'auth/internal-error'
      ) {
        // Fallback smoothly to top-level mobile browser redirect flow
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirErr) {
          setError(redirErr instanceof Error ? redirErr.message : 'Google redirect sign-in failed.');
        }
      } else {
        setError(popupErr instanceof Error ? popupErr.message : 'Google sign-in failed.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRedirectFlow = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithRedirect(auth, googleProvider);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google redirect sign-in failed.');
      setBusy(false);
    }
  };

  const handleContinueWithExisting = async () => {
    if (!existingUser) return;
    setBusy(true);
    setError(null);
    try {
      await finalizeAndReturnToApp(existingUser, null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resume Google account.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-[#03050c] text-white flex items-center justify-center p-5">
      <div className="w-full max-w-sm p-[1.5px] rounded-2xl rgb-border-animated">
        <div className="bg-[#060914] rounded-[15px] p-6 space-y-5 text-center">
          <div className="w-16 h-16 mx-auto rounded-2xl p-[1.5px] rgb-border-animated">
            <img
              src="/src/assets/images/abit_boss_logo_1797068239509.jpg"
              alt="ABIT BOSS"
              className="w-full h-full object-cover rounded-[14px]"
            />
          </div>

          <div className="space-y-1">
            <h1 className="font-display text-lg font-bold tracking-wide">ABIT BOSS · GOOGLE</h1>
            <p className="text-xs text-slate-400">
              Select your phone&apos;s saved Gmail account to stay signed in inside the app.
            </p>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-200 flex items-start gap-2 text-left">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {callbackDeepLink ? (
            <div className="space-y-3">
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-200 flex items-center justify-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Account verified! Tap below if app did not open automatically.</span>
              </div>
              <a
                href={callbackIntentLink || callbackDeepLink}
                className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-500 text-slate-950 font-bold text-sm block"
              >
                Open ABIT BOSS App
              </a>
              <a
                href={callbackDeepLink}
                className="w-full py-2 px-4 rounded-xl bg-slate-900 border border-slate-700 text-slate-200 font-medium text-xs block"
              >
                Fallback Deep Link
              </a>
            </div>
          ) : (
            <div className="space-y-2.5">
              {existingUser && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleContinueWithExisting}
                  className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-400 text-slate-950 font-bold text-sm hover:opacity-95 transition-opacity disabled:opacity-50 truncate"
                >
                  Continue as {extractFirebaseEmail(existingUser)}
                </button>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={handleChooseGoogleAccount}
                className="w-full py-3 px-4 rounded-xl bg-white text-slate-950 font-semibold text-sm hover:bg-slate-100 transition-colors flex items-center justify-center gap-2.5 disabled:opacity-50"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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
                <span>
                  {busy
                    ? 'Opening Google...'
                    : existingUser
                    ? 'Switch Gmail Account'
                    : 'Choose Phone Gmail Account'}
                </span>
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={handleRedirectFlow}
                className="w-full py-2 px-3 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 hover:text-white text-xs flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Direct Google Redirect (if popup blocked)</span>
              </button>
            </div>
          )}

          <a
            href={`abitbots://auth-callback?target=${encodeURIComponent(target)}&error=${encodeURIComponent('Cancelled')}`}
            className="inline-flex items-center justify-center gap-1.5 text-xs text-slate-400 hover:text-white pt-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to ABIT BOSS App</span>
          </a>
        </div>
      </div>
    </div>
  );
};
