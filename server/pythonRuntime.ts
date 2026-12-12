import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export interface PythonRuntimeInfo {
  pythonBin: string;
  hasPip: boolean;
  source: 'system' | 'portable';
}

const PINNED_TAG = '20261211';
const PINNED_VERSION = '3.11.18';

let cachedRuntime: PythonRuntimeInfo | null = null;
let bootstrapPromise: Promise<PythonRuntimeInfo> | null = null;

function execFileCheck(
  command: string,
  args: string[],
  timeoutMs = 15000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout || '',
        stderr: stderr || (err ? err.message : ''),
      });
    });
  });
}

function resolveTarBinary(): string {
  for (const candidate of ['/usr/bin/tar', '/bin/tar', 'tar']) {
    if (candidate === 'tar' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'tar';
}

function getPortableBaseDir(): string {
  const preferred = path.resolve(process.cwd(), 'runtime', 'python');
  try {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = path.resolve('/tmp', 'abit-python');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

function getPortablePythonPath(baseDir: string): string {
  return path.join(baseDir, 'python', 'bin', 'python3');
}

async function checkPythonCandidate(binPath: string): Promise<{ works: boolean; hasPip: boolean }> {
  const ver = await execFileCheck(binPath, ['--version'], 8000);
  if (!ver.ok) {
    return { works: false, hasPip: false };
  }
  const pip = await execFileCheck(binPath, ['-m', 'pip', '--version'], 8000);
  return { works: true, hasPip: pip.ok };
}

function resolveTargetArch(): 'x86_64' | 'aarch64' {
  return process.arch === 'arm64' ? 'aarch64' : 'x86_64';
}

async function discoverDownloadUrls(): Promise<string[]> {
  const arch = resolveTargetArch();
  const pinnedUrl =
    `https://github.com/astral-sh/python-build-standalone/releases/download/${PINNED_TAG}/` +
    `cpython-${PINNED_VERSION}%2B${PINNED_TAG}-${arch}-unknown-linux-gnu-install_only_stripped.tar.gz`;
  const pinnedFullUrl =
    `https://github.com/astral-sh/python-build-standalone/releases/download/${PINNED_TAG}/` +
    `cpython-${PINNED_VERSION}%2B${PINNED_TAG}-${arch}-unknown-linux-gnu-install_only.tar.gz`;

  const urls = [pinnedUrl, pinnedFullUrl];

  try {
    const latestRes = await fetch(
      'https://github.com/astral-sh/python-build-standalone/releases/latest',
      { redirect: 'follow' }
    );
    const finalUrl = latestRes.url || '';
    const tagMatch = finalUrl.match(/\/tag\/([^/?#]+)/);
    if (tagMatch && tagMatch[1]) {
      const tag = tagMatch[1];
      const assetsRes = await fetch(
        `https://github.com/astral-sh/python-build-standalone/releases/expanded_assets/${encodeURIComponent(tag)}`
      );
      if (assetsRes.ok) {
        const html = await assetsRes.text();
        const pattern = new RegExp(
          `href="([^"]*cpython-3\\.11\\.[^"]*${arch}-unknown-linux-gnu-install_only(?:_stripped)?\\.tar\\.gz)"`,
          'g'
        );
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(html)) !== null) {
          const href = match[1].startsWith('http')
            ? match[1]
            : `https://github.com${match[1]}`;
          if (!urls.includes(href)) {
            urls.push(href);
          }
        }
      }
    }
  } catch {
    // Fallback to pinned URLs only
  }

  return urls;
}

async function bootstrapPortablePython(): Promise<PythonRuntimeInfo> {
  const baseDir = getPortableBaseDir();
  const existingPortable = getPortablePythonPath(baseDir);

  if (fs.existsSync(existingPortable)) {
    const check = await checkPythonCandidate(existingPortable);
    if (check.works) {
      return { pythonBin: existingPortable, hasPip: check.hasPip, source: 'portable' };
    }
    fs.rmSync(path.join(baseDir, 'python'), { recursive: true, force: true });
  }

  // Prefer system Python only if BOTH python3 AND pip work
  const systemCandidates = [
    '/usr/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3.11',
    '/usr/bin/python3.12',
    'python3',
  ];

  let fallbackSystemPython: string | null = null;
  for (const candidate of systemCandidates) {
    if (candidate.startsWith('/') && !fs.existsSync(candidate)) {
      continue;
    }
    const check = await checkPythonCandidate(candidate);
    if (check.works && check.hasPip) {
      return { pythonBin: candidate, hasPip: true, source: 'system' };
    }
    if (check.works && !fallbackSystemPython) {
      fallbackSystemPython = candidate;
    }
  }

  // Provision standalone CPython 3.11 (includes pip, venv, ssl, ctypes, pty)
  const urls = await discoverDownloadUrls();
  const archivePath = path.join(baseDir, `python-${Date.now()}.tar.gz`);
  const tarBin = resolveTarBinary();

  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url, { redirect: 'follow' });
      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status} downloading portable Python`);
      }

      const fileStream = fs.createWriteStream(archivePath);
      await pipeline(Readable.fromWeb(resp.body as import('stream/web').ReadableStream), fileStream);

      fs.rmSync(path.join(baseDir, 'python'), { recursive: true, force: true });
      const extractRes = await execFileCheck(tarBin, ['-xzf', archivePath, '-C', baseDir], 60000);
      if (fs.existsSync(archivePath)) {
        fs.rmSync(archivePath, { force: true });
      }
      if (!extractRes.ok) {
        throw new Error(`tar extract failed: ${extractRes.stderr}`);
      }

      if (fs.existsSync(existingPortable)) {
        try {
          fs.chmodSync(existingPortable, 0o755);
        } catch {
          // ignore chmod failures
        }
        const check = await checkPythonCandidate(existingPortable);
        if (check.works) {
          console.log(`[ABIT] Portable Python runtime ready at ${existingPortable} (pip: ${check.hasPip})`);
          return { pythonBin: existingPortable, hasPip: check.hasPip, source: 'portable' };
        }
      }
      throw new Error('Extracted archive did not contain runnable python3');
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (fs.existsSync(archivePath)) {
        try {
          fs.rmSync(archivePath, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  // Emergency fallback: if system python3 exists (without pip), still let scripts run
  if (fallbackSystemPython) {
    console.warn(`[ABIT] Using system Python without pip (${fallbackSystemPython}): ${lastErr?.message || ''}`);
    return { pythonBin: fallbackSystemPython, hasPip: false, source: 'system' };
  }

  throw new Error(
    `Python runtime unavailable and bootstrap failed (${lastErr?.message || 'unknown error'}).`
  );
}

export async function ensurePythonRuntime(): Promise<PythonRuntimeInfo> {
  if (cachedRuntime) {
    if (cachedRuntime.source === 'system' || fs.existsSync(cachedRuntime.pythonBin)) {
      return cachedRuntime;
    }
    cachedRuntime = null;
  }

  if (!bootstrapPromise) {
    bootstrapPromise = bootstrapPortablePython()
      .then((info) => {
        cachedRuntime = info;
        return info;
      })
      .finally(() => {
        bootstrapPromise = null;
      });
  }

  return bootstrapPromise;
}
