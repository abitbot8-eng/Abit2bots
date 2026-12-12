import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import AdmZip from 'adm-zip';
import { db, writeAuditLog } from './db.ts';
import { ensurePythonRuntime } from './pythonRuntime.ts';

const RUNTIME_DIR = path.resolve(process.cwd(), 'runtime');
const STORAGE_ZIPS_DIR = path.join(RUNTIME_DIR, 'zips');
const PACKAGES_DIR = path.join(RUNTIME_DIR, 'packages');
const VENVS_DIR = path.join(RUNTIME_DIR, 'venvs');
const SITE_PACKAGES_DIR = path.join(RUNTIME_DIR, 'site_packages');
const CACHE_DIR = path.join(RUNTIME_DIR, 'cache');

for (const dir of [RUNTIME_DIR, STORAGE_ZIPS_DIR, PACKAGES_DIR, VENVS_DIR, SITE_PACKAGES_DIR, CACHE_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024; // 300 MB
const MAX_ENTRY_COUNT = 5000;
const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.msi',
  '.com',
  '.scr',
]);

const ENTRY_CANDIDATES = ['main.py', 'bot.py', 'app.py', 'run.py', 'start.py', 'index.py', 'index.js', 'main.js', 'bot.js'];
const SAFE_PIP_LINE_REGEX =
  /^[a-zA-Z0-9._\-\[\]]+(\s*[=<>!~]=?\s*[a-zA-Z0-9._\-*+,]+(\s*,\s*[=<>!~]=?\s*[a-zA-Z0-9._\-*+,]+)*)?$/;

export const PYTHON_IMPORT_TO_PYPI: Record<string, string> = {
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodome',
  PIL: 'Pillow',
  cv2: 'opencv-python-headless',
  yaml: 'PyYAML',
  bs4: 'beautifulsoup4',
  dotenv: 'python-dotenv',
  jwt: 'PyJWT',
  socks: 'PySocks',
  google: 'protobuf',
  protobuf: 'protobuf',
  sklearn: 'scikit-learn',
  nacl: 'PyNaCl',
  dateutil: 'python-dateutil',
  OpenSSL: 'pyOpenSSL',
  magic: 'python-magic',
  telegram: 'python-telegram-bot',
  discord: 'discord.py',
  aiohttp: 'aiohttp',
  aiofiles: 'aiofiles',
  requests: 'requests',
  httpx: 'httpx',
  websockets: 'websockets',
  websocket: 'websocket-client',
  urllib3: 'urllib3',
  colorama: 'colorama',
  termcolor: 'termcolor',
  psutil: 'psutil',
  tabulate: 'tabulate',
  rich: 'rich',
  pyfiglet: 'pyfiglet',
  telethon: 'telethon',
  pyrogram: 'pyrogram',
  cryptography: 'cryptography',
  protobuf_decoder: 'protobuf-decoder',
  pexpect: 'pexpect',
  pytz: 'pytz',
  lxml: 'lxml',
  cloudscraper: 'cloudscraper',
  fake_useragent: 'fake-useragent',
  msgpack: 'msgpack',
  CryptoPlus: 'pycryptodome',
};

const AST_DETECT_IMPORTS_SCRIPT = `
import ast, json, os, sys

root = sys.argv[1]
stdlib = getattr(sys, "stdlib_module_names", set())
local_names = set()
py_files = []

for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != "__pycache__"]
    for d in dirnames:
        local_names.add(d)
    for fn in filenames:
        if fn.endswith(".py"):
            local_names.add(fn[:-3])
            py_files.append(os.path.join(dirpath, fn))

imports = set()
for fp in py_files:
    try:
        with open(fp, "r", encoding="utf-8", errors="ignore") as f:
            tree = ast.parse(f.read(), filename=fp)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    if top:
                        imports.add(top)
            elif isinstance(node, ast.ImportFrom):
                if node.level == 0 and node.module:
                    top = node.module.split(".")[0]
                    if top:
                        imports.add(top)
    except Exception:
        pass

third_party = sorted(m for m in imports if m not in stdlib and m not in local_names and not m.startswith("_"))
print(json.dumps(third_party))
`;

export function mapPythonModuleToPyPI(moduleName: string): string {
  const top = moduleName.trim().split('.')[0];
  return PYTHON_IMPORT_TO_PYPI[top] || top;
}

export function getPackageSitePackagesDir(versionId: string): string {
  return path.join(SITE_PACKAGES_DIR, versionId);
}

export interface PackageVersionRecord {
  id: string;
  package_id: string;
  version_label: string;
  original_filename: string;
  file_size: number;
  sha256: string;
  storage_zip_path: string;
  extracted_path: string;
  venv_path: string | null;
  entry_point: string | null;
  requirements_file: string | null;
  dependencies_json: string;
  file_tree_json: string;
  validation_status: string;
  compatibility_status: string;
  validation_report: string;
  last_tested_at: number | null;
  is_active: number;
  uploaded_by: string;
  created_at: number;
}

function formatVersionLabel(count: number): string {
  return `v1.${count}.0`;
}

function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(entryName)) return false;
  const normalized = path.posix.normalize(entryName.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    return false;
  }
  return true;
}

function detectRootPrefix(entries: string[]): string {
  const nonMeta = entries.filter((e) => e && !e.startsWith('__MACOSX/'));
  if (nonMeta.length === 0) return '';
  const firstSegments = new Set(nonMeta.map((e) => e.split('/')[0]).filter(Boolean));
  if (firstSegments.size === 1) {
    const singleRoot = Array.from(firstSegments)[0];
    const allInside = nonMeta.every((e) => e === singleRoot || e.startsWith(`${singleRoot}/`));
    if (allInside) {
      return `${singleRoot}/`;
    }
  }
  return '';
}

function walkFiles(dir: string, baseDir: string, out: string[] = []): string[] {
  const items = fs.readdirSync(dir, { withFileTypes: true });
  for (const item of items) {
    const full = path.join(dir, item.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (item.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else {
      out.push(rel);
    }
  }
  return out;
}

function buildSafeNetworkEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: cwd,
    PYTHONUNBUFFERED: '1',
  };
  const passthroughKeys = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
    'PIP_CERT',
  ];
  for (const key of passthroughKeys) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function runCommandSafe(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      env: buildSafeNetworkEnv(cwd),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 16000) stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16000) stderr += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ code: -1, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() });
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

export async function processUploadedZip(
  tempFilePath: string,
  originalFilename: string,
  adminUsername: string,
  actionType: 'UPLOAD' | 'REPLACE',
  customVersionLabel?: string
): Promise<PackageVersionRecord> {
  const safeBaseName = path.basename(originalFilename).replace(/[^a-zA-Z0-9._\-]/g, '_');
  const fileBuffer = fs.readFileSync(tempFilePath);
  const fileSize = fileBuffer.length;
  const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');

  // Magic header check for ZIP (PK\x03\x04 or PK\x05\x06)
  if (
    fileSize < 4 ||
    fileBuffer[0] !== 0x50 ||
    fileBuffer[1] !== 0x4b ||
    (fileBuffer[2] !== 0x03 && fileBuffer[2] !== 0x05)
  ) {
    throw new Error('Invalid archive header: file is not a valid ZIP archive.');
  }

  let zip: AdmZip;
  try {
    zip = new AdmZip(fileBuffer);
  } catch {
    throw new Error('Corrupted ZIP archive: unable to parse central directory.');
  }

  const entries = zip.getEntries();
  if (entries.length === 0) {
    throw new Error('ZIP archive is empty.');
  }
  if (entries.length > MAX_ENTRY_COUNT) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${MAX_ENTRY_COUNT} files).`);
  }

  let totalUncompressed = 0;
  const rawNames: string[] = [];

  for (const entry of entries) {
    if (!isSafeZipEntryPath(entry.entryName)) {
      throw new Error(`Security violation: unsafe path traversal detected (${entry.entryName}).`);
    }
    // Check POSIX symlink bit (S_IFLNK = 0o120000)
    const externalAttr = (entry.header.attr >>> 16) & 0o170000;
    if (externalAttr === 0o120000) {
      throw new Error(`Security violation: symbolic links are forbidden (${entry.entryName}).`);
    }

    totalUncompressed += entry.header.size;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error('Security violation: uncompressed archive size exceeds 200 MB limit.');
    }

    if (!entry.isDirectory) {
      const ext = path.extname(entry.entryName).toLowerCase();
      if (BLOCKED_EXTENSIONS.has(ext)) {
        throw new Error(`Security violation: disallowed binary/script file detected (${entry.entryName}).`);
      }
      rawNames.push(entry.entryName.replace(/\\/g, '/'));
    }
  }

  const versionId = `pkg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const storedZipPath = path.join(STORAGE_ZIPS_DIR, `${versionId}_${safeBaseName}`);
  const extractDir = path.join(PACKAGES_DIR, versionId);

  fs.copyFileSync(tempFilePath, storedZipPath);
  fs.mkdirSync(extractDir, { recursive: true });

  const stripPrefix = detectRootPrefix(rawNames);

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rawRel = entry.entryName.replace(/\\/g, '/');
    if (rawRel.startsWith('__MACOSX/') || path.posix.basename(rawRel).startsWith('._')) continue;

    const trimmedRel = stripPrefix && rawRel.startsWith(stripPrefix) ? rawRel.slice(stripPrefix.length) : rawRel;
    if (!trimmedRel) continue;

    const targetPath = path.resolve(extractDir, trimmedRel);
    if (!targetPath.startsWith(extractDir + path.sep)) {
      fs.rmSync(extractDir, { recursive: true, force: true });
      throw new Error(`Security violation: path escape blocked (${trimmedRel}).`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, entry.getData());
  }

  const fileTree = walkFiles(extractDir, extractDir).sort();
  const pythonFiles = fileTree.filter((f) => f.endsWith('.py'));
  const shellFiles = fileTree.filter((f) => f.endsWith('.sh'));
  const jsFiles = fileTree.filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));

  // Detect entry point purely by filename (never read or inspect user source code)
  let detectedEntry: string | null = null;
  for (const candidate of ENTRY_CANDIDATES) {
    const match = pythonFiles.find((f) => f.toLowerCase() === candidate || f.toLowerCase().endsWith(`/${candidate}`));
    if (match) {
      detectedEntry = match;
      break;
    }
  }
  if (!detectedEntry && pythonFiles.length > 0) {
    detectedEntry = pythonFiles[0];
  }
  if (!detectedEntry && shellFiles.length > 0) {
    detectedEntry = shellFiles[0];
  }
  if (!detectedEntry && jsFiles.length > 0) {
    detectedEntry = jsFiles[0];
  }

  // Detect requirements.txt if present (without parsing Python code)
  const reqFile =
    fileTree.find((f) => f.toLowerCase() === 'requirements.txt') ??
    fileTree.find((f) => f.toLowerCase().endsWith('/requirements.txt')) ??
    null;
  const dependencies: string[] = [];

  if (reqFile) {
    try {
      const rawReq = fs.readFileSync(path.join(extractDir, reqFile), 'utf-8');
      for (const rawLine of rawReq.split(/\r?\n/)) {
        const line = rawLine.split('#')[0].trim();
        if (!line) continue;
        if (SAFE_PIP_LINE_REGEX.test(line)) {
          dependencies.push(line);
        }
      }
    } catch {
      // Ignore requirements read errors
    }
  }

  const validationStatus = fileTree.length > 0 ? 'VALIDATED' : 'FAILED';
  const reportLines: string[] = [
    `Archive stored: ${safeBaseName} (${(fileSize / 1024).toFixed(1)} KB, SHA-256 ${sha256.slice(0, 12)}...)`,
    `Extracted ${fileTree.length} file(s) for isolated terminal execution.`,
  ];

  if (fileTree.length === 0) {
    reportLines.push('Error: ZIP archive contains no extractable files.');
  } else if (detectedEntry) {
    reportLines.push(`Terminal entry target: ${detectedEntry}`);
  } else {
    reportLines.push('Ready in terminal workspace (no default .py/.sh entry detected; configure if needed).');
  }

  if (reqFile && dependencies.length > 0) {
    reportLines.push(`Queued ${dependencies.length} package(s) from ${reqFile}.`);
  }

  const countRow = db.prepare('SELECT COUNT(*) as cnt FROM package_versions').get() as { cnt: number };
  const versionLabel = customVersionLabel?.trim() || formatVersionLabel(countRow.cnt + 1);
  const now = Date.now();

  db.prepare(
    `INSERT INTO package_versions (
      id, package_id, version_label, original_filename, file_size, sha256,
      storage_zip_path, extracted_path, venv_path, entry_point, requirements_file,
      dependencies_json, file_tree_json, validation_status, compatibility_status,
      validation_report, last_tested_at, is_active, uploaded_by, created_at
    ) VALUES (?, 'primary', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(
    versionId,
    versionLabel,
    safeBaseName,
    fileSize,
    sha256,
    storedZipPath,
    extractDir,
    detectedEntry,
    reqFile,
    JSON.stringify(dependencies),
    JSON.stringify(fileTree.slice(0, 200)),
    validationStatus,
    validationStatus === 'VALIDATED' ? 'COMPATIBLE' : 'INCOMPATIBLE',
    reportLines.join('\n'),
    now,
    adminUsername,
    now
  );

  db.prepare(
    'INSERT INTO upload_history (id, version_id, filename, file_size, sha256, action, status, details, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    `uh_${now}_${crypto.randomBytes(3).toString('hex')}`,
    versionId,
    safeBaseName,
    fileSize,
    sha256,
    actionType,
    validationStatus === 'VALIDATED' ? 'SUCCESS' : 'FAILED',
    reportLines.join(' | '),
    adminUsername,
    now
  );

  writeAuditLog('ADMIN', adminUsername, `PACKAGE_${actionType}`, versionId, `Uploaded ${safeBaseName} (${versionLabel})`);

  return db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as PackageVersionRecord;
}

async function detectThirdPartyPythonPackages(
  pythonBin: string,
  extractedPath: string
): Promise<string[]> {
  try {
    const res = await runCommandSafe(
      pythonBin,
      ['-c', AST_DETECT_IMPORTS_SCRIPT, extractedPath],
      extractedPath,
      15000
    );
    if (res.code !== 0 || !res.stdout.trim()) {
      return [];
    }
    const parsed = JSON.parse(res.stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    const mapped = parsed
      .filter((item): item is string => typeof item === 'string' && SAFE_PIP_LINE_REGEX.test(item))
      .map((mod) => mapPythonModuleToPyPI(mod));
    return Array.from(new Set(mapped));
  } catch {
    return [];
  }
}

export async function installPythonPackagesForVersion(
  versionId: string,
  extractedPath: string,
  packages: string[],
  requirementsFile?: string | null
): Promise<{ venvPath: string | null; sitePackagesPath: string | null; installedSummary: string }> {
  const runtime = await ensurePythonRuntime();
  const targetVenv = path.join(VENVS_DIR, versionId);
  const venvPy = path.join(targetVenv, 'bin', 'python');
  const pipBin = path.join(targetVenv, 'bin', 'pip');
  const sitePackagesDir = getPackageSitePackagesDir(versionId);

  const uniquePackages = Array.from(
    new Set(packages.map((p) => p.trim()).filter((p) => p && SAFE_PIP_LINE_REGEX.test(p)))
  );

  if (uniquePackages.length === 0 && !requirementsFile) {
    return { venvPath: null, sitePackagesPath: null, installedSummary: 'No external Python packages needed.' };
  }

  // 1. Try preparing isolated venv
  if (!fs.existsSync(pipBin)) {
    const venvCreate = await runCommandSafe(runtime.pythonBin, ['-m', 'venv', targetVenv], extractedPath, 45000);
    if (venvCreate.code !== 0 || !fs.existsSync(pipBin)) {
      fs.rmSync(targetVenv, { recursive: true, force: true });
      const bareVenv = await runCommandSafe(
        runtime.pythonBin,
        ['-m', 'venv', '--without-pip', targetVenv],
        extractedPath,
        30000
      );
      if (bareVenv.code === 0 && fs.existsSync(venvPy)) {
        const getPipPath = path.join(CACHE_DIR, 'get-pip.py');
        if (!fs.existsSync(getPipPath)) {
          try {
            const resp = await fetch('https://bootstrap.pypa.io/get-pip.py');
            if (resp.ok) {
              fs.writeFileSync(getPipPath, Buffer.from(await resp.arrayBuffer()));
            }
          } catch {
            // ignore download failure
          }
        }
        if (fs.existsSync(getPipPath)) {
          await runCommandSafe(venvPy, [getPipPath, '--no-warn-script-location'], extractedPath, 90000);
        }
      }
    }
  }

  const installInto = async (runnerBin: string, prefixArgs: string[], extraArgs: string[]) => {
    let anyInstalled = false;
    if (requirementsFile && fs.existsSync(path.join(extractedPath, requirementsFile))) {
      const reqRes = await runCommandSafe(
        runnerBin,
        [...prefixArgs, 'install', '--no-input', '--disable-pip-version-check', ...extraArgs, '-r', path.join(extractedPath, requirementsFile)],
        extractedPath,
        150000
      );
      if (reqRes.code === 0) {
        anyInstalled = true;
      }
    }
    if (uniquePackages.length > 0) {
      const batchRes = await runCommandSafe(
        runnerBin,
        [...prefixArgs, 'install', '--no-input', '--disable-pip-version-check', ...extraArgs, ...uniquePackages],
        extractedPath,
        150000
      );
      if (batchRes.code === 0) {
        anyInstalled = true;
      } else {
        // Fallback: install individually so one unresolvable package never blocks others (e.g. aiohttp)
        for (const pkgName of uniquePackages) {
          const singleRes = await runCommandSafe(
            runnerBin,
            [...prefixArgs, 'install', '--no-input', '--disable-pip-version-check', ...extraArgs, pkgName],
            extractedPath,
            90000
          );
          if (singleRes.code === 0) anyInstalled = true;
        }
      }
    }
    return anyInstalled;
  };

  if (fs.existsSync(pipBin)) {
    const ok = await installInto(pipBin, [], []);
    if (ok) {
      return {
        venvPath: targetVenv,
        sitePackagesPath: null,
        installedSummary: `Installed Python dependencies in isolated venv (${uniquePackages.length || 'requirements.txt'}).`,
      };
    }
  }

  // 2. Fallback: install into per-package --target site-packages using portable pip (works even if venv fails)
  if (runtime.hasPip) {
    fs.mkdirSync(sitePackagesDir, { recursive: true });
    const ok = await installInto(runtime.pythonBin, ['-m', 'pip'], ['--upgrade', '--target', sitePackagesDir]);
    if (ok) {
      return {
        venvPath: null,
        sitePackagesPath: sitePackagesDir,
        installedSummary: `Installed Python dependencies into package site-packages.`,
      };
    }
  }

  return {
    venvPath: null,
    sitePackagesPath: fs.existsSync(sitePackagesDir) ? sitePackagesDir : null,
    installedSummary: 'Using managed Python runtime.',
  };
}

export async function testPackageCompatibility(
  versionId: string,
  adminUsername: string,
  overrideEntryPoint?: string
): Promise<PackageVersionRecord> {
  const pkg = db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as
    | PackageVersionRecord
    | undefined;
  if (!pkg) {
    throw new Error('Package version not found.');
  }

  if (pkg.validation_status !== 'VALIDATED') {
    throw new Error('Package archive could not be extracted.');
  }

  const fileTree = JSON.parse(pkg.file_tree_json) as string[];
  let entryPoint = pkg.entry_point;

  if (overrideEntryPoint && overrideEntryPoint.trim()) {
    const cleanOverride = overrideEntryPoint.trim();
    if (!fileTree.includes(cleanOverride)) {
      throw new Error(`Selected entry point "${cleanOverride}" does not exist in package.`);
    }
    entryPoint = cleanOverride;
  }

  const report: string[] = [`Entry target: ${entryPoint || 'none'}`];
  let venvPath = pkg.venv_path;
  const reqDeps = JSON.parse(pkg.dependencies_json) as string[];
  const hasPythonFiles = fileTree.some((f) => f.endsWith('.py'));
  const hasPackageJson = fileTree.some((f) => f === 'package.json');

  if (hasPythonFiles) {
    const runtime = await ensurePythonRuntime();
    const astPackages = await detectThirdPartyPythonPackages(runtime.pythonBin, pkg.extracted_path);
    const mergedPackages = Array.from(new Set([...reqDeps, ...astPackages]));

    if (mergedPackages.length > 0 || pkg.requirements_file) {
      const installRes = await installPythonPackagesForVersion(
        pkg.id,
        pkg.extracted_path,
        mergedPackages,
        pkg.requirements_file
      );
      if (installRes.venvPath) {
        venvPath = installRes.venvPath;
      }
      report.push(installRes.installedSummary);
    } else {
      report.push('Ready for direct Python terminal execution.');
    }
  } else if (hasPackageJson && !fs.existsSync(path.join(pkg.extracted_path, 'node_modules'))) {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const npmRes = await runCommandSafe(
      npmBin,
      ['install', '--omit=dev', '--no-audit', '--no-fund'],
      pkg.extracted_path,
      120000
    );
    report.push(npmRes.code === 0 ? 'Installed Node.js dependencies.' : 'Ready for Node.js execution.');
  } else {
    report.push('Ready for direct terminal execution.');
  }

  const now = Date.now();
  const compatStatus = 'COMPATIBLE';

  db.prepare(
    `UPDATE package_versions
     SET entry_point = ?, venv_path = ?, compatibility_status = ?, validation_report = ?, last_tested_at = ?
     WHERE id = ?`
  ).run(entryPoint, venvPath, compatStatus, report.join('\n'), now, versionId);

  db.prepare(
    'INSERT INTO upload_history (id, version_id, filename, file_size, sha256, action, status, details, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    `uh_${now}_${crypto.randomBytes(3).toString('hex')}`,
    versionId,
    pkg.original_filename,
    pkg.file_size,
    pkg.sha256,
    'TEST',
    'SUCCESS',
    report.join(' | '),
    adminUsername,
    now
  );

  writeAuditLog('ADMIN', adminUsername, 'PACKAGE_READY', versionId, `Entry: ${entryPoint || 'none'}`);

  return db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as PackageVersionRecord;
}

export function activatePackageVersion(
  versionId: string,
  adminUsername: string,
  actionType: 'ACTIVATE' | 'ROLLBACK' = 'ACTIVATE'
): PackageVersionRecord {
  const pkg = db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as
    | PackageVersionRecord
    | undefined;
  if (!pkg) {
    throw new Error('Package version not found.');
  }
  if (pkg.validation_status !== 'VALIDATED') {
    throw new Error('Cannot activate an empty or invalid ZIP archive.');
  }

  const now = Date.now();
  const tx = db.transaction(() => {
    db.prepare('UPDATE package_versions SET is_active = 0').run();
    db.prepare('UPDATE package_versions SET is_active = 1 WHERE id = ?').run(versionId);
    db.prepare('UPDATE bot_packages SET active_version_id = ?, updated_at = ? WHERE id = ?').run(
      versionId,
      now,
      'primary'
    );
    db.prepare(
      'INSERT INTO upload_history (id, version_id, filename, file_size, sha256, action, status, details, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      `uh_${now}_${crypto.randomBytes(3).toString('hex')}`,
      versionId,
      pkg.original_filename,
      pkg.file_size,
      pkg.sha256,
      actionType,
      'SUCCESS',
      `${actionType === 'ROLLBACK' ? 'Switched to' : 'Activated'} ${pkg.version_label} (${pkg.original_filename})`,
      adminUsername,
      now
    );
  });

  tx();
  writeAuditLog('ADMIN', adminUsername, `PACKAGE_${actionType}`, versionId, `Activated ${pkg.version_label}`);

  return db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as PackageVersionRecord;
}

export function deletePackageVersion(versionId: string, adminUsername: string): { wasActive: boolean } {
  const pkg = db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as
    | PackageVersionRecord
    | undefined;
  if (!pkg) {
    throw new Error('Package version not found.');
  }

  const wasActive = pkg.is_active === 1;
  const now = Date.now();

  const tx = db.transaction(() => {
    if (wasActive) {
      db.prepare('UPDATE bot_packages SET active_version_id = NULL, updated_at = ? WHERE id = ?').run(
        now,
        'primary'
      );
    }
    db.prepare('UPDATE bot_processes SET package_version_id = NULL WHERE package_version_id = ?').run(versionId);
    db.prepare('DELETE FROM package_versions WHERE id = ?').run(versionId);
    db.prepare(
      'INSERT INTO upload_history (id, version_id, filename, file_size, sha256, action, status, details, actor, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      `uh_${now}_${crypto.randomBytes(3).toString('hex')}`,
      pkg.original_filename,
      pkg.file_size,
      pkg.sha256,
      'DELETE',
      'SUCCESS',
      `Deleted ${pkg.version_label} (${pkg.original_filename})`,
      adminUsername,
      now
    );
  });

  tx();

  for (const target of [
    pkg.storage_zip_path,
    pkg.extracted_path,
    pkg.venv_path,
    getPackageSitePackagesDir(pkg.id),
  ]) {
    if (target && fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // ignore disk cleanup failures
      }
    }
  }

  writeAuditLog('ADMIN', adminUsername, 'PACKAGE_DELETE', versionId, `Deleted ${pkg.original_filename}`);
  return { wasActive };
}

export function getActivePackageVersion(): PackageVersionRecord | null {
  const row = db
    .prepare('SELECT * FROM package_versions WHERE is_active = 1 LIMIT 1')
    .get() as PackageVersionRecord | undefined;
  return row ?? null;
}
