import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2 } from 'lucide-react';
import {
  auth,
  GoogleAuthProvider,
  googleProvider,
  signInWithPopup,
} from '../firebase';

interface ApkGoogleAuthScreenProps {
  target: 'user' | 'admin';
}

export const ApkGoogleAuthScreen: React.FC<ApkGoogleAuthScreenProps> = ({ target }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState<string | null>(null);

  const handleChooseGoogleAccount = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const cred = GoogleAuthProvider.credentialFromResult(result);
      const accessToken = cred?.accessToken || '';
      const idToken = cred?.idToken || '';

      if (!accessToken && !idToken) {
        throw new Error('Google credential tokens were not returned. Please try again.');
      }

      const params = new URLSearchParams();
      if (accessToken) params.set('access_token', accessToken);
      if (idToken) params.set('id_token', idToken);
      params.set('target', target);

      const deepLink = `abitbots://auth-callback?${params.toString()}`;
      setCallbackUrl(deepLink);
      window.location.href = deepLink;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed.';
      setError(msg);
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
              Select your phone&apos;s saved Gmail account to continue in the app.
            </p>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-200 flex items-start gap-2 text-left">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {callbackUrl ? (
            <div className="space-y-3">
              <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-200 flex items-center justify-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Account verified! Returning to ABIT BOSS...</span>
              </div>
              <a
                href={callbackUrl}
                className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-500 text-slate-950 font-bold text-sm block"
              >
                Open ABIT BOSS App
              </a>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={handleChooseGoogleAccount}
              className="w-full py-3 px-4 rounded-xl bg-white text-slate-950 font-semibold text-sm hover:bg-slate-100 transition-colors flex items-center justify-center gap-2.5 disabled:opacity-50"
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
              <span>{busy ? 'Opening Google...' : 'Choose Phone Gmail Account'}</span>
            </button>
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
