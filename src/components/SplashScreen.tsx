import React, { useEffect, useState } from 'react';

interface SplashScreenProps {
  onDone: () => void;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({ onDone }) => {
  const [fadingOut, setFadingOut] = useState(false);

  useEffect(() => {
    const fadeTimer = window.setTimeout(() => {
      setFadingOut(true);
    }, 1550);
    const doneTimer = window.setTimeout(() => {
      onDone();
    }, 1950);

    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(doneTimer);
    };
  }, [onDone]);

  return (
    <div
      className={`fixed inset-0 z-[100] bg-[#03050c] flex flex-col items-center justify-center p-6 transition-opacity duration-300 ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
      aria-label="ABIT BOSS Splash Screen"
    >
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(6,182,212,0.16),rgba(168,85,247,0.08)_38%,transparent_72%)] pointer-events-none" />

      <div className="relative flex flex-col items-center gap-6 splash-3d-stage">
        <div className="splash-3d-card p-[2.5px] rounded-[34px] rgb-border-animated shadow-[0_0_55px_-8px_rgba(34,211,238,0.65)]">
          <div className="w-36 h-36 sm:w-40 sm:h-40 rounded-[31px] bg-[#060914] p-1.5 overflow-hidden">
            <img
              src="/src/assets/images/abit_boss_logo_1797068239509.jpg"
              alt="ABIT BOSS Logo"
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover rounded-[26px]"
            />
          </div>
        </div>

        <div className="text-center space-y-1.5 splash-title-rise">
          <h1 className="font-display text-3xl sm:text-4xl font-extrabold tracking-[0.18em] text-transparent bg-clip-text bg-gradient-to-r from-cyan-300 via-white to-purple-300 drop-shadow-[0_0_18px_rgba(34,211,238,0.45)]">
            ABIT BOSS
          </h1>
          <p className="font-mono text-[11px] tracking-[0.26em] text-cyan-300/80 uppercase">
            ABIT FFYT GUILD BOTS
          </p>
        </div>

        <div className="w-36 h-1 rounded-full bg-slate-800/90 overflow-hidden">
          <div className="h-full bg-gradient-to-r from-cyan-400 via-purple-400 to-cyan-400 splash-bar-fill" />
        </div>
      </div>
    </div>
  );
};
