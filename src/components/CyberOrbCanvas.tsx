import React, { useEffect, useRef } from 'react';
import type { BotStatus } from '../types';

interface CyberOrbCanvasProps {
  botStatus: BotStatus;
  pulseNonce: number;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
  lat: number;
  lon: number;
}

const PALETTES: Array<{
  primary: [number, number, number];
  secondary: [number, number, number];
  core: [number, number, number];
}> = [
  { primary: [34, 211, 238], secondary: [56, 189, 248], core: [103, 232, 249] }, // Cyan Core
  { primary: [168, 85, 247], secondary: [129, 140, 248], core: [216, 180, 254] }, // Violet Core
  { primary: [16, 185, 129], secondary: [45, 212, 191], core: [110, 231, 183] }, // Emerald Core
  { primary: [244, 63, 94], secondary: [245, 158, 11], core: [253, 164, 175] }, // Crimson Overdrive
];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixRgb(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): [number, number, number] {
  return [
    Math.round(lerp(a[0], b[0], t)),
    Math.round(lerp(a[1], b[1], t)),
    Math.round(lerp(a[2], b[2], t)),
  ];
}

function buildFibonacciSphere(count: number): { points: Vec3[]; edges: Array<[number, number]> } {
  const points: Vec3[] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const radiusAtY = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    const x = Math.cos(theta) * radiusAtY;
    const z = Math.sin(theta) * radiusAtY;
    const lat = Math.asin(y);
    const lon = Math.atan2(z, x);
    points.push({ x, y, z, lat, lon });
  }

  const edges: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const dx = points[i].x - points[j].x;
      const dy = points[i].y - points[j].y;
      const dz = points[i].z - points[j].z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq < 0.23) {
        edges.push([i, j]);
      }
    }
  }

  return { points, edges };
}

export const CyberOrbCanvas: React.FC<CyberOrbCanvasProps> = ({ botStatus, pulseNonce }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const statusRef = useRef<BotStatus>(botStatus);
  const boostRef = useRef(0);
  const shockwavesRef = useRef<Array<{ radius: number; alpha: number; paletteIdx: number }>>([]);
  const lookShiftRef = useRef(0);

  useEffect(() => {
    statusRef.current = botStatus;
  }, [botStatus]);

  useEffect(() => {
    if (pulseNonce <= 0) return;
    boostRef.current = Math.min(2.6, boostRef.current + 1.15);
    lookShiftRef.current += 0.42;
    shockwavesRef.current.push({
      radius: 0.35,
      alpha: 0.85,
      paletteIdx: Math.floor(lookShiftRef.current) % PALETTES.length,
    });
    if (shockwavesRef.current.length > 5) {
      shockwavesRef.current.shift();
    }
  }, [pulseNonce]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const { points, edges } = buildFibonacciSphere(110);

    let rafId = 0;
    let width = 320;
    let height = 320;
    let dpr = 1;
    let rotY = 0.2;
    let rotX = 0.35;
    let rotZ = 0;
    let time = 0;
    let lastTs = performance.now();

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = Math.max(120, parent.clientWidth);
      height = Math.max(120, parent.clientHeight);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (ro && canvas.parentElement) ro.observe(canvas.parentElement);

    const drawFrame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.004, (now - lastTs) / 1000));
      lastTs = now;

      const status = statusRef.current;
      const isRunning = status === 'RUNNING';
      const isStarting = status === 'STARTING';
      const isAlert = status === 'ERROR' || status === 'EXPIRED';

      const baseSpeed = isStarting ? 1.55 : isRunning ? 0.92 : isAlert ? 0.45 : 0.34;
      const speedMult = reducedMotion ? 0 : baseSpeed + boostRef.current;
      boostRef.current = Math.max(0, boostRef.current - dt * 1.45);

      if (!reducedMotion) {
        time += dt * (0.8 + speedMult * 0.55);
        rotY += dt * 0.55 * speedMult;
        rotX += dt * 0.24 * speedMult;
        rotZ += dt * 0.14 * speedMult;
      }

      // Continuous look morphing as the orb moves
      const morphFloat = (time * 0.18 + lookShiftRef.current) % PALETTES.length;
      const idxA = isAlert ? 3 : Math.floor(morphFloat) % PALETTES.length;
      const idxB = isAlert ? 3 : (idxA + 1) % PALETTES.length;
      const blend = isAlert ? 0 : morphFloat - Math.floor(morphFloat);

      const curPal = {
        primary: mixRgb(PALETTES[idxA].primary, PALETTES[idxB].primary, blend),
        secondary: mixRgb(PALETTES[idxA].secondary, PALETTES[idxB].secondary, blend),
        core: mixRgb(PALETTES[idxA].core, PALETTES[idxB].core, blend),
      };

      ctx.clearRect(0, 0, width, height);

      const cx = width / 2;
      const cy = height / 2;
      const baseRadius = Math.min(width, height) * 0.31;

      // 1. Ambient Nebula Core Glow
      const auraGrad = ctx.createRadialGradient(cx, cy, baseRadius * 0.1, cx, cy, baseRadius * 1.85);
      auraGrad.addColorStop(
        0,
        `rgba(${curPal.core[0]}, ${curPal.core[1]}, ${curPal.core[2]}, ${isRunning ? 0.34 : 0.22})`
      );
      auraGrad.addColorStop(
        0.45,
        `rgba(${curPal.primary[0]}, ${curPal.primary[1]}, ${curPal.primary[2]}, 0.12)`
      );
      auraGrad.addColorStop(1, 'rgba(2, 4, 8, 0)');
      ctx.fillStyle = auraGrad;
      ctx.fillRect(0, 0, width, height);

      // Geometry wave morph factor (evolves smoothly over movement)
      const waveAmp = 0.06 + 0.08 * Math.abs(Math.sin(time * 0.45)) + Math.min(0.12, boostRef.current * 0.06);
      const waveFreq = 3 + Math.round(2 * Math.sin(time * 0.22));

      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);
      const cosZ = Math.cos(rotZ);
      const sinZ = Math.sin(rotZ);

      const projected: Array<{ px: number; py: number; z: number; alpha: number; size: number }> = [];
      const fov = baseRadius * 3.1;

      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const wave =
          1 +
          waveAmp *
            Math.sin(p.lat * waveFreq + time * 1.9) *
            Math.cos(p.lon * (waveFreq - 1) - time * 1.3);

        let x = p.x * wave;
        let y = p.y * wave;
        let z = p.z * wave;

        // Rotate Y
        const x1 = x * cosY - z * sinY;
        const z1 = x * sinY + z * cosY;
        // Rotate X
        const y2 = y * cosX - z1 * sinX;
        const z2 = y * sinX + z1 * cosX;
        // Rotate Z
        const x3 = x1 * cosZ - y2 * sinZ;
        const y3 = x1 * sinZ + y2 * cosZ;

        const worldZ = z2 * baseRadius;
        const persp = fov / (fov - worldZ);
        const px = cx + x3 * baseRadius * persp;
        const py = cy + y3 * baseRadius * persp;
        const depthNorm = (z2 + 1.2) / 2.4;
        const alpha = Math.max(0.12, Math.min(0.92, depthNorm * 0.85));
        const size = Math.max(1.1, 2.7 * persp * (0.6 + depthNorm * 0.5));
        projected.push({ px, py, z: z2, alpha, size });
      }

      // 2. Geodesic 3D Wireframe Edges
      ctx.lineWidth = 0.85;
      for (let e = 0; e < edges.length; e++) {
        const [aIdx, bIdx] = edges[e];
        const a = projected[aIdx];
        const b = projected[bIdx];
        const avgDepth = (a.z + b.z) * 0.5;
        if (avgDepth < -0.55) continue;
        const lineAlpha = Math.max(0.05, Math.min(0.42, (avgDepth + 0.8) * 0.25));
        ctx.strokeStyle = `rgba(${curPal.primary[0]}, ${curPal.primary[1]}, ${curPal.primary[2]}, ${lineAlpha})`;
        ctx.beginPath();
        ctx.moveTo(a.px, a.py);
        ctx.lineTo(b.px, b.py);
        ctx.stroke();
      }

      // 3. Tilted 3D Gyroscope Orbital Rings
      const ringConfigs = [
        { tiltX: 1.08, tiltY: rotY * 0.7, rMult: 1.24, spin: time * 1.1, col: curPal.primary, dash: [14, 9] },
        { tiltX: -0.82, tiltY: -rotY * 0.9, rMult: 1.4, spin: -time * 0.85, col: curPal.secondary, dash: [6, 12] },
        { tiltX: 0.35 + Math.sin(time * 0.4) * 0.25, tiltY: rotX * 1.4, rMult: 1.56, spin: time * 0.6, col: curPal.core, dash: [22, 14] },
      ];

      for (const ring of ringConfigs) {
        const r = baseRadius * ring.rMult;
        const steps = 48;
        ctx.save();
        ctx.lineWidth = 1.25;
        ctx.setLineDash(ring.dash);
        ctx.lineDashOffset = -ring.spin * 26;
        ctx.strokeStyle = `rgba(${ring.col[0]}, ${ring.col[1]}, ${ring.col[2]}, ${isRunning ? 0.55 : 0.34})`;
        ctx.beginPath();
        const cTX = Math.cos(ring.tiltX);
        const sTX = Math.sin(ring.tiltX);
        const cTY = Math.cos(ring.tiltY);
        const sTY = Math.sin(ring.tiltY);

        for (let s = 0; s <= steps; s++) {
          const ang = (s / steps) * Math.PI * 2 + ring.spin * 0.4;
          const rx = Math.cos(ang);
          const ry = Math.sin(ang);
          const rz = 0;

          const ry1 = ry * cTX - rz * sTX;
          const rz1 = ry * sTX + rz * cTX;
          const rx2 = rx * cTY - rz1 * sTY;
          const rz2 = rx * sTY + rz1 * cTY;

          const persp = fov / (fov - rz2 * r);
          const px = cx + rx2 * r * persp;
          const py = cy + ry1 * r * persp;
          if (s === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      }

      // 4. Inner Holographic Core + Glowing Vertices
      const innerGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, baseRadius * 0.52);
      innerGrad.addColorStop(0, `rgba(${curPal.core[0]}, ${curPal.core[1]}, ${curPal.core[2]}, 0.55)`);
      innerGrad.addColorStop(0.55, `rgba(${curPal.primary[0]}, ${curPal.primary[1]}, ${curPal.primary[2]}, 0.16)`);
      innerGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = innerGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, baseRadius * 0.52, 0, Math.PI * 2);
      ctx.fill();

      for (let i = 0; i < projected.length; i++) {
        const pt = projected[i];
        const col = i % 3 === 0 ? curPal.core : i % 2 === 0 ? curPal.primary : curPal.secondary;
        ctx.fillStyle = `rgba(${col[0]}, ${col[1]}, ${col[2]}, ${pt.alpha})`;
        ctx.beginPath();
        ctx.arc(pt.px, pt.py, pt.size, 0, Math.PI * 2);
        ctx.fill();
      }

      // 5. Command / Activity Shockwave Pulses
      for (let i = shockwavesRef.current.length - 1; i >= 0; i--) {
        const sw = shockwavesRef.current[i];
        sw.radius += dt * 1.9;
        sw.alpha -= dt * 1.15;
        if (sw.alpha <= 0) {
          shockwavesRef.current.splice(i, 1);
          continue;
        }
        const swCol = PALETTES[sw.paletteIdx]?.core || curPal.core;
        ctx.strokeStyle = `rgba(${swCol[0]}, ${swCol[1]}, ${swCol[2]}, ${sw.alpha * 0.65})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(cx, cy, baseRadius * sw.radius, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    rafId = window.requestAnimationFrame(drawFrame);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="absolute inset-0 w-full h-full pointer-events-none select-none"
    />
  );
};
