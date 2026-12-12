import React, { useState, useEffect } from 'react';
import { KeyRound, X, MessageCircle, Play, AlertCircle } from 'lucide-react';

interface AccessKeyModalProps {
  isOpen: boolean;
  existingActiveKey?: {
    keyCode: string;
    durationLabel: string;
    remainingSeconds: number;
  } | null;
  userEmail: string;
  onClose: () => void;
  onSubmitKey: (keyCode: string) => Promise<void>;
}

export const AccessKeyModal: React.FC<AccessKeyModalProps> = ({
  isOpen,
  existingActiveKey,
  userEmail,
  onClose,
  onSubmitKey,
}) => {
  const [keyCode, setKeyCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      if (existingActiveKey && existingActiveKey.remainingSeconds > 0) {
        setKeyCode(existingActiveKey.keyCode);
      } else {
        setKeyCode('');
      }
    }
  }, [isOpen, existingActiveKey]);

  if (!isOpen) return null;

  const prefilledMessage = encodeURIComponent(
    `Hello ABIT FFYT, I want to buy an Access Key for ABIT FFYT GUILD BOTS. My account email is: ${userEmail}`
  );
  const whatsappHref = `https://wa.me/9779821308267?text=${prefilledMessage}`;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = keyCode.trim();
    if (!trimmed) {
      setError('Please enter your access key.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmitKey(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Key validation failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="access-key-modal-title"
    >
      <div className="w-full max-w-md p-[1.5px] rounded-2xl rgb-border-animated rgb-glow-purple">
        <div className="bg-[#090E1D] rounded-[15px] p-6 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <KeyRound className="w-5 h-5 text-cyan-400" />
              <h2
                id="access-key-modal-title"
                className="font-display text-lg font-bold tracking-wide text-white"
              >
                ENTER ACCESS KEY
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {existingActiveKey && existingActiveKey.remainingSeconds > 0 && (
            <div className="p-3 rounded-lg bg-cyan-500/10 border border-cyan-500/30 text-xs text-cyan-100 space-y-1">
              <p className="font-semibold text-cyan-300">Active Key Detected</p>
              <p className="font-mono text-slate-200">
                {existingActiveKey.keyCode} · {Math.floor(existingActiveKey.remainingSeconds / 60)}m remaining
              </p>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/40 text-xs text-red-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Access Key Code
              </label>
              <input
                type="text"
                autoFocus
                value={keyCode}
                onChange={(e) => setKeyCode(e.target.value.toUpperCase())}
                placeholder="ABIT-XXXX-XXXX-XXXX"
                className="w-full px-4 py-3 rounded-lg bg-black border border-slate-700 font-mono text-sm tracking-wider text-cyan-200 placeholder-slate-600 focus:outline-none focus:border-cyan-400"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-3 px-4 rounded-lg bg-gradient-to-r from-cyan-500 via-purple-500 to-cyan-500 text-white font-semibold text-sm hover:opacity-95 transition-opacity flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <Play className="w-4 h-4" />
              <span>{submitting ? 'Validating Key & Starting...' : 'Validate Key & Start Bot'}</span>
            </button>
          </form>

          <div className="pt-4 border-t border-slate-800/90 space-y-3">
            <div className="text-center space-y-1">
              <p className="text-xs font-semibold tracking-wider text-emerald-300">
                BUY KEY FROM WHATSAPP
              </p>
              <p className="text-xs font-mono text-slate-400">WhatsApp: +9779821308267</p>
            </div>
            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full py-2.5 px-4 rounded-lg bg-emerald-500/15 border border-emerald-400/50 text-emerald-200 text-sm font-semibold hover:bg-emerald-500/25 transition-colors flex items-center justify-center gap-2"
            >
              <MessageCircle className="w-4 h-4 text-emerald-400" />
              <span>Buy Key on WhatsApp (+9779821308267)</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
