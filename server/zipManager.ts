import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import AdmZip from 'adm-zip';
import { db, writeAuditLog } from './db.ts';

const RUNTIME_DIR = path.resolve(process.cwd(), 'runtime');
const STORAGE_ZIPS_DIR = path.join(RUNTIME_DIR, 'zips');
const PACKAGES_DIR = path.join(RUNTIME_DIR, 'packages');
const VENVS_DIR = path.join(RUNTIME_DIR, 'venvs');
const CACHE_DIR = path.join(RUNTIME_DIR, 'cache');

for (const dir of [RUNTIME_DIR, STORAGE_ZIPS_DIR, PACKAGES_DIR, VENVS_DIR, CACHE_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024; // 200 MB
const MAX_ENTRY_COUNT = 1200;
const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.msi',
  '.com',
  '.scr',
]);

const ENTRY_CANDIDATES = ['main.py', 'bot.py', 'app.py', 'run.py', 'start.py', 'index.py'];
const SAFE_PIP_LINE_REGEX = /^[a-zA-Z0-9._\-\[\]]+([=<>!~]=?[a-zA-Z0-9._\-*+,]+)?$/;
const IMPORT_TO_PIP_MAP: Record<string, string> = {
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodomex',
  PIL: 'pillow',
  cv2: 'opencv-python',
  yaml: 'pyyaml',
  bs4: 'beautifulsoup4',
  dotenv: 'python-dotenv',
  jwt: 'pyjwt',
  google: 'protobuf',
  google_play_scraper: 'google-play-scraper',
  protobuf_decoder: 'protobuf-decoder',
  telegram: 'python-telegram-bot',
  telebot: 'pytelegrambotapi',
  socks: 'pysocks',
  nacl: 'pynacl',
  dateutil: 'python-dateutil',
};

async function scanPythonImportsAsPipPackages(extractDir: string): Promise<string[]> {
  const pyScript = `
import ast, json, os, sys
root = sys.argv[1]
stdlib = getattr(sys, "stdlib_module_names", set())
all_files = []
imports = set()
for r, _, files in os.walk(root):
    for fn in files:
        rel = os.path.relpath(os.path.join(r, fn), root)
        all_files.append(rel)
        if fn.endswith(".py"):
            try:
                src = open(os.path.join(r, fn), "r", encoding="utf-8", errors="ignore").read()
                tree = ast.parse(src)
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        for a in node.names:
                            imports.add(a.name.split(".")[0])
                    elif isinstance(node, ast.ImportFrom) and node.module:
                        imports.add(node.module.split(".")[0])
            except Exception:
                pass
local_mods = {os.path.splitext(os.path.basename(f))[0] for f in all_files if f.endswith(".py")}
local_dirs = {f.split(os.sep)[0] for f in all_files if os.sep in f}
third_party = sorted(m for m in imports if m and m not in stdlib and m not in local_mods and m not in local_dirs)
print(json.dumps(third_party))
`;
  const res = await runCommandSafe('python3', ['-c', pyScript, extractDir], extractDir, 10000);
  if (res.code !== 0) return [];
  try {
    const rawMods = JSON.parse(res.stdout.trim()) as string[];
    const mapped = new Set<string>();
    for (const mod of rawMods) {
      const pipName = IMPORT_TO_PIP_MAP[mod] || mod;
      if (SAFE_PIP_LINE_REGEX.test(pipName)) {
        mapped.add(pipName);
      }
    }
    return Array.from(mapped).sort();
  } catch {
    return [];
  }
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
    if (rawRel.startsWith('__MACOSX/')) continue;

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

  // Detect entry point
  let detectedEntry: string | null = null;
  for (const candidate of ENTRY_CANDIDATES) {
    const match = pythonFiles.find((f) => f.toLowerCase() === candidate);
    if (match) {
      detectedEntry = match;
      break;
    }
  }
  if (!detectedEntry) {
    for (const pyFile of pythonFiles) {
      const content = fs.readFileSync(path.join(extractDir, pyFile), 'utf-8');
      if (content.includes('__main__')) {
        detectedEntry = pyFile;
        break;
      }
    }
  }
  if (!detectedEntry && pythonFiles.length > 0) {
    detectedEntry = pythonFiles[0];
  }

  // Detect requirements.txt & inspect dependencies
  const reqFile = fileTree.find((f) => f.toLowerCase() === 'requirements.txt') ?? null;
  const dependencies: string[] = [];
  const unsafeReqLines: string[] = [];

  if (reqFile) {
    const rawReq = fs.readFileSync(path.join(extractDir, reqFile), 'utf-8');
    for (const rawLine of rawReq.split(/\r?\n/)) {
      const line = rawLine.split('#')[0].trim();
      if (!line) continue;
      if (!SAFE_PIP_LINE_REGEX.test(line)) {
        unsafeReqLines.push(line);
      } else {
        dependencies.push(line);
      }
    }
  }

  let validationStatus = 'VALIDATED';
  const reportLines: string[] = [
    `Archive verified: ${safeBaseName} (${(fileSize / 1024).toFixed(1)} KB, SHA-256 ${sha256.slice(0, 12)}...)`,
    `Extracted ${fileTree.length} files (${pythonFiles.length} Python modules).`,
  ];

  if (pythonFiles.length === 0) {
    validationStatus = 'FAILED';
    reportLines.push('Error: No Python (.py) files found in archive.');
  } else {
    reportLines.push(`Detected entry point: ${detectedEntry}`);
  }

  if (unsafeReqLines.length > 0) {
    validationStatus = 'FAILED';
    reportLines.push(`Security rejection in requirements.txt: unsafe directives (${unsafeReqLines.join(', ')})`);
  } else if (reqFile) {
    reportLines.push(`Detected ${dependencies.length} dependency spec(s) in ${reqFile}.`);
  } else {
    const autoDeps = await scanPythonImportsAsPipPackages(extractDir);
    for (const d of autoDeps) dependencies.push(d);
    if (dependencies.length > 0) {
      reportLines.push(`Auto-detected ${dependencies.length} Python dependency package(s): ${dependencies.join(', ')}`);
    } else {
      reportLines.push('No external dependencies required (standard library Python runtime).');
    }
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
    ) VALUES (?, 'primary', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'UNTESTED', ?, NULL, 0, ?, ?)`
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
    reportLines.join('\n'),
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
    throw new Error('Package failed initial security validation and cannot be tested.');
  }

  const fileTree = JSON.parse(pkg.file_tree_json) as string[];
  const pythonFiles = fileTree.filter((f) => f.endsWith('.py'));
  let entryPoint = pkg.entry_point;

  if (overrideEntryPoint && overrideEntryPoint.trim()) {
    const cleanOverride = overrideEntryPoint.trim();
    if (!pythonFiles.includes(cleanOverride)) {
      throw new Error(`Selected entry point "${cleanOverride}" does not exist in package.`);
    }
    entryPoint = cleanOverride;
  }

  if (!entryPoint || !pythonFiles.includes(entryPoint)) {
    throw new Error('No valid Python entry point configured for this package.');
  }

  const report: string[] = [];
  let compatible = true;

  // 1. Check python3 runtime
  const pyVer = await runCommandSafe('python3', ['--version'], pkg.extracted_path, 5000);
  if (pyVer.code !== 0) {
    compatible = false;
    report.push(`Python runtime error: ${pyVer.stderr || 'python3 unavailable'}`);
  } else {
    report.push(`Runtime detected: ${pyVer.stdout.trim()}`);
  }

  // 2. Compile-check all Python files (static syntax verification, no execution)
  if (compatible && pythonFiles.length > 0) {
    const compileCheck = await runCommandSafe(
      'python3',
      ['-m', 'py_compile', ...pythonFiles],
      pkg.extracted_path,
      15000
    );
    if (compileCheck.code !== 0) {
      compatible = false;
      report.push(`Syntax check failed:\n${compileCheck.stderr || compileCheck.stdout}`);
    } else {
      report.push(`Syntax verification passed for ${pythonFiles.length} Python file(s).`);
    }
  }

  // 3. Install dependencies into isolated venv (from requirements.txt OR AST-detected imports)
  let venvPath = pkg.venv_path;
  let deps = JSON.parse(pkg.dependencies_json) as string[];
  if (deps.length === 0 && !pkg.requirements_file) {
    deps = await scanPythonImportsAsPipPackages(pkg.extracted_path);
    if (deps.length > 0) {
      db.prepare('UPDATE package_versions SET dependencies_json = ? WHERE id = ?').run(
        JSON.stringify(deps),
        pkg.id
      );
    }
  }

  if (compatible && deps.length > 0) {
    const targetVenv = path.join(VENVS_DIR, pkg.id);
    const venvPy = path.join(targetVenv, 'bin', 'python');
    const pipBin = path.join(targetVenv, 'bin', 'pip');

    if (!fs.existsSync(pipBin)) {
      const venvCreate = await runCommandSafe('python3', ['-m', 'venv', targetVenv], pkg.extracted_path, 30000);
      if (venvCreate.code !== 0 || !fs.existsSync(pipBin)) {
        fs.rmSync(targetVenv, { recursive: true, force: true });
        const bareVenv = await runCommandSafe(
          'python3',
          ['-m', 'venv', '--without-pip', targetVenv],
          pkg.extracted_path,
          30000
        );
        if (bareVenv.code !== 0 || !fs.existsSync(venvPy)) {
          compatible = false;
          report.push(`Virtualenv creation failed: ${bareVenv.stderr || venvCreate.stderr || 'venv error'}`);
        } else {
          const getPipPath = path.join(CACHE_DIR, 'get-pip.py');
          if (!fs.existsSync(getPipPath)) {
            try {
              const resp = await fetch('https://bootstrap.pypa.io/get-pip.py');
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              const buf = Buffer.from(await resp.arrayBuffer());
              fs.writeFileSync(getPipPath, buf);
            } catch (err) {
              compatible = false;
              report.push(
                `Failed to download pip bootstrap: ${err instanceof Error ? err.message : 'network error'}`
              );
            }
          }
          if (compatible) {
            const bootPip = await runCommandSafe(
              venvPy,
              [getPipPath, '--no-warn-script-location'],
              pkg.extracted_path,
              90000
            );
            if (bootPip.code !== 0 || !fs.existsSync(pipBin)) {
              compatible = false;
              report.push(`Failed to bootstrap pip in venv: ${bootPip.stderr || bootPip.stdout}`);
            }
          }
        }
      }
    }

    if (compatible) {
      const pipArgs = pkg.requirements_file
        ? ['install', '--no-input', '--disable-pip-version-check', '-r', path.join(pkg.extracted_path, pkg.requirements_file)]
        : ['install', '--no-input', '--disable-pip-version-check', ...deps.filter((d) => SAFE_PIP_LINE_REGEX.test(d))];

      const pipRes = await runCommandSafe(pipBin, pipArgs, pkg.extracted_path, 180000);
      if (pipRes.code !== 0) {
        compatible = false;
        report.push(`Dependency installation failed:\n${pipRes.stderr || pipRes.stdout}`);
      } else {
        venvPath = targetVenv;
        report.push(`Installed ${deps.length} dependency package(s) into isolated worker venv (${deps.join(', ')}).`);
      }
    }
  } else if (compatible) {
    report.push('No external pip dependencies required.');
  }

  // 4. Verify entry point AST / top-level structure without executing side effects
  if (compatible) {
    const pythonBin = venvPath ? path.join(venvPath, 'bin', 'python') : 'python3';
    const astCheck = await runCommandSafe(
      pythonBin,
      ['-c', `import ast, sys; ast.parse(open(sys.argv[1], 'r', encoding='utf-8').read()); print('AST_OK')`, entryPoint],
      pkg.extracted_path,
      5000
    );
    if (astCheck.code !== 0 || !astCheck.stdout.includes('AST_OK')) {
      compatible = false;
      report.push(`Entry point AST inspection failed: ${astCheck.stderr}`);
    } else {
      report.push(`Entry point "${entryPoint}" AST verified and worker-compatible.`);
    }
  }

  const now = Date.now();
  const compatStatus = compatible ? 'COMPATIBLE' : 'INCOMPATIBLE';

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
    compatible ? 'SUCCESS' : 'FAILED',
    report.join(' | '),
    adminUsername,
    now
  );

  writeAuditLog('ADMIN', adminUsername, 'PACKAGE_TEST', versionId, `Compatibility ${compatStatus}`);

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
    throw new Error('Cannot activate a package that failed security validation.');
  }
  if (pkg.compatibility_status !== 'COMPATIBLE') {
    throw new Error('Cannot activate an untested or incompatible package. Run compatibility test first.');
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
      `${actionType === 'ROLLBACK' ? 'Rolled back to' : 'Activated'} ${pkg.version_label} (${pkg.original_filename})`,
      adminUsername,
      now
    );
  });

  tx();
  writeAuditLog('ADMIN', adminUsername, `PACKAGE_${actionType}`, versionId, `Activated ${pkg.version_label}`);

  return db.prepare('SELECT * FROM package_versions WHERE id = ?').get(versionId) as PackageVersionRecord;
}

export function getActivePackageVersion(): PackageVersionRecord | null {
  const row = db
    .prepare('SELECT * FROM package_versions WHERE is_active = 1 LIMIT 1')
    .get() as PackageVersionRecord | undefined;
  return row ?? null;
}
