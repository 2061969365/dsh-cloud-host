#!/usr/bin/env node
'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ENV = process.env;
const IS_WIN = process.platform === 'win32';
const HOME = ENV.HOME || ENV.USERPROFILE || process.cwd();
const CWD = process.cwd();

function envInt(name, fallback) {
  const v = Number.parseInt(ENV[name] ?? '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
function envBool(name, fallback) {
  const v = String(ENV[name] ?? '').trim().toLowerCase();
  if (v === '') return fallback;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}
function envDiskLimitMb() {
  const raw = String(ENV.DISK_LIMIT_MB ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'auto') {
    const serverDisk = Number.parseInt(ENV.SERVER_DISK ?? '', 10);
    return Number.isFinite(serverDisk) && serverDisk > 0 ? serverDisk : 0;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

const CONFIG = {
  publicPort: envInt('SERVER_PORT', envInt('PORT', 8080)),
  bind: ENV.BIND_ADDR || '0.0.0.0',
  internalBase: envInt('DSH_INTERNAL_PORT', 18787),
  dshHome: path.resolve(ENV.DSH_HOME || path.join(HOME, '.dsh')),
  workspace: path.resolve(ENV.DSH_WORKSPACE || HOME),
  memLimitMb: envInt('MEM_LIMIT_MB', envInt('SERVER_MEMORY', 25600)),
  diskLimitMb: envDiskLimitMb(),
  cleanIntervalMin: envInt('CLEAN_INTERVAL_MIN', 30),
  tmpTtlH: envInt('TMP_TTL_HOURS', 24),
  cacheTtlH: envInt('CACHE_TTL_HOURS', 24 * 7),
  logTtlH: envInt('LOG_TTL_HOURS', 24 * 7),
  attachTtlH: envInt('ATTACH_TTL_HOURS', 24 * 14),
  sessionTtlH: envInt('SESSION_TTL_HOURS', 0),
  tempWarnMb: envInt('DSH_TEMP_WARN_MB', 8192),
  minFreeMb: envInt('DSH_MIN_FREE_MB', 5120),
  subprocessMaxAgeMin: envInt('SUBPROCESS_MAX_AGE_MIN', 60),
  autoRestart: envBool('AUTO_RESTART', true),
  autoInstall: envBool('DSH_AUTO_INSTALL', true),
  dshVersion: ENV.DSH_VERSION || 'latest',
  openGate: envBool('DSH_OPEN_GATE', false),
  basicAuth: ENV.BASIC_AUTH || '',
  hostToken: ENV.HOST_TOKEN || '',
  nodeBin: ENV.DSH_NODE_BIN || process.execPath,
  pnpmVersion: ENV.DSH_PNPM_VERSION || '11',
  dshExtraArgs: String(ENV.DSH_EXTRA_ARGS || '').split(/\s+/).filter(Boolean),
};

CONFIG.tmpDir = path.join(CONFIG.dshHome, 'tmp');
CONFIG.logFile = ENV.LOG_FILE === '' ? null : path.resolve(ENV.LOG_FILE || path.join(CONFIG.dshHome, 'logs', 'host.log'));
CONFIG.logMaxMb = envInt('LOG_MAX_MB', 10);
CONFIG.lastExitFile = path.join(CONFIG.dshHome, 'last-exit.json');

const state = {
  phase: 'idle',
  child: null,
  pid: null,
  internalPort: null,
  nodeVersion: process.versions.node,
  pnpmVersion: null,
  startedAt: 0,
  readyAt: 0,
  exitCode: null,
  restarts: 0,
  token: null,
  launchUrl: null,
  announced: null,
  lastCleanup: null,
  lastDiskMb: null,
  lastRssMb: null,
  stopping: false,
};

const LOG_LIMIT = 800;
const logs = [];
let logSeq = 0;
const logStreams = new Set();

let fileLog = null;
let fileLogLines = 0;
function openFileLog() {
  if (!CONFIG.logFile) return;
  try {
    fs.mkdirSync(path.dirname(CONFIG.logFile), { recursive: true });
    try {
      const stat = fs.statSync(CONFIG.logFile);
      if (stat.size > CONFIG.logMaxMb * 1048576) fs.renameSync(CONFIG.logFile, `${CONFIG.logFile}.1`);
    } catch {}
    fileLog = fs.createWriteStream(CONFIG.logFile, { flags: 'a' });
    fileLog.on('error', () => {
      fileLog = null;
    });
  } catch {
    fileLog = null;
  }
}
function rotateFileLog() {
  if (!fileLog || fileLog.bytesWritten < CONFIG.logMaxMb * 1048576) return;
  try {
    fileLog.end();
    fs.renameSync(CONFIG.logFile, `${CONFIG.logFile}.1`);
  } catch {}
  openFileLog();
}
openFileLog();

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
}

function maskSecrets(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s"']+/gi, '$1***')
    .replace(/(authorization:\s*(?:bearer|basic)\s+)\S+/gi, '$1***');
}

function log(line, tag = 'host', opts = {}) {
  let clean = stripAnsi(line).replace(/\r$/, '');
  if (!clean) return;
  if (!opts.raw) clean = maskSecrets(clean);
  const entry = { seq: ++logSeq, at: new Date().toISOString(), tag, line: clean };
  logs.push(entry);
  if (logs.length > LOG_LIMIT) logs.splice(0, logs.length - LOG_LIMIT);
  console.log(`[${tag}] ${clean}`);
  if (fileLog) {
    try {
      fileLog.write(`${entry.at} [${tag}] ${maskSecrets(entry.line)}\n`);
      fileLogLines += 1;
      if (fileLogLines % 500 === 0) rotateFileLog();
    } catch {}
  }
  for (const res of logStreams) {
    try {
      res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry)}\n\n`);
    } catch {
      logStreams.delete(res);
    }
  }
}

function writeLastExit(reason, extra = {}) {
  try {
    const payload = {
      at: new Date().toISOString(),
      reason,
      phase: state.phase,
      exitCode: state.exitCode,
      pid: state.pid,
      internalPort: state.internalPort,
      restarts: state.restarts,
      uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
      memLimitMb: CONFIG.memLimitMb,
      diskLimitMb: CONFIG.diskLimitMb,
      ...extra,
      tail: logs.slice(-80).map((entry) => `${entry.at} [${entry.tag}] ${maskSecrets(entry.line)}`),
    };
    fs.mkdirSync(path.dirname(CONFIG.lastExitFile), { recursive: true });
    fs.writeFileSync(CONFIG.lastExitFile, JSON.stringify(payload, null, 2));
  } catch {}
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 32);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function controlSecret() {
  return CONFIG.hostToken || state.token || '';
}

function isAuthed(req, url) {
  const secret = controlSecret();
  if (!secret) return false;
  const queryToken = url.searchParams.get('token');
  if (queryToken && safeEqual(queryToken, secret)) return true;
  const cookies = parseCookies(req.headers.cookie);
  return Boolean(cookies.dsh_host && safeEqual(cookies.dsh_host, hashSecret(secret)));
}

function checkBasicAuth(req, res) {
  if (!CONFIG.basicAuth) return true;
  const header = req.headers.authorization || '';
  const expected = 'Basic ' + Buffer.from(CONFIG.basicAuth).toString('base64');
  if (header === expected) return true;
  res.writeHead(401, { 'www-authenticate': 'Basic realm="dsh"' });
  res.end('auth required');
  return false;
}

function loopbackAuthority() {
  return `127.0.0.1:${state.internalPort}`;
}

function rewriteHeaders(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = key.toLowerCase();
    if (name === 'host') out.host = loopbackAuthority();
    else if (name === 'origin') out.origin = `http://${loopbackAuthority()}`;
    else if (name === 'referer') {
      try {
        const ref = new URL(String(value));
        out.referer = `http://${loopbackAuthority()}${ref.pathname}${ref.search}`;
      } catch {
        out.referer = `http://${loopbackAuthority()}/`;
      }
    } else if (name.startsWith('x-forwarded-')) {
      continue;
    } else {
      out[name] = value;
    }
  }
  return out;
}

async function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function pickInternalPort() {
  for (let port = CONFIG.internalBase; port < CONFIG.internalBase + 32; port += 1) {
    if (port === CONFIG.publicPort) continue;
    if (await isPortFree(port)) return port;
  }
  throw new Error(`no free internal port in ${CONFIG.internalBase}..${CONFIG.internalBase + 31}`);
}

function dshCandidates() {
  const list = [];
  if (ENV.DSH_BIN) list.push(path.resolve(ENV.DSH_BIN));
  list.push(path.join(CONFIG.workspace, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  list.push(path.join(CWD, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  list.push(path.join(__dirname, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  list.push(path.join(HOME, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  if (!IS_WIN) {
    list.push('/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js');
    list.push('/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js');
  }
  return [...new Set(list)];
}

async function resolveDsh() {
  for (const candidate of dshCandidates()) {
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {}
  }
  return null;
}

function runCommand(command, args, options = {}) {
  const { tag = 'cmd', ...spawnOptions } = options;
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      out += text;
      for (const line of text.split('\n')) log(line, tag);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      err += text;
      for (const line of text.split('\n')) log(line, tag);
    });
    child.on('error', (error) => resolve({ code: -1, out, err: String(error.message || error) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function nodeVersionAtLeast(current, minimum) {
  const parse = (value) => String(value).replace(/^v/, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const have = parse(current);
  const need = parse(minimum);
  for (let i = 0; i < 3; i += 1) {
    if (have[i] > need[i]) return true;
    if (have[i] < need[i]) return false;
  }
  return true;
}

function runtimeEnv(runtime, extra = {}) {
  const pathValue = [runtime.pathDir, ENV.PATH || ''].filter(Boolean).join(IS_WIN ? ';' : ':');
  return { ...ENV, ...extra, PATH: pathValue, Path: pathValue };
}

function npmCliPath(runtime) {
  const candidates = IS_WIN
    ? [path.join(runtime.pathDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [
        path.join(runtime.pathDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.join(runtime.pathDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function npmInvocation(runtime) {
  const cli = npmCliPath(runtime);
  if (cli) return { command: runtime.nodeBin, prefix: [cli] };
  return { command: IS_WIN ? 'npm.cmd' : 'npm', prefix: [] };
}

function httpGet(url, redirects = 6) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'user-agent': 'dsh-cloud-host' } }, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects > 0) {
        response.resume();
        resolve(httpGet(new URL(response.headers.location, url).href, redirects - 1));
        return;
      }
      resolve(response);
    });
    request.on('error', reject);
    request.setTimeout(120000, () => request.destroy(new Error(`timeout: ${url}`)));
  });
}

async function fetchText(url) {
  const response = await httpGet(url);
  if ((response.statusCode || 0) !== 200) {
    response.resume();
    throw new Error(`HTTP ${response.statusCode} for ${url}`);
  }
  return new Promise((resolve, reject) => {
    let text = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => (text += chunk));
    response.on('end', () => resolve(text));
    response.on('error', reject);
  });
}

async function fetchToFile(url, dest) {
  const response = await httpGet(url);
  if ((response.statusCode || 0) !== 200) {
    response.resume();
    throw new Error(`HTTP ${response.statusCode} for ${url}`);
  }
  const total = Number(response.headers['content-length'] || 0);
  let received = 0;
  let reported = 0;
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    response.on('data', (chunk) => {
      received += chunk.length;
      if (received - reported >= 16 * 1048576) {
        reported = received;
        const suffix = total ? `/${Math.round(total / 1048576)}` : '';
        log(`downloading ${path.basename(dest)}: ${Math.round(received / 1048576)}${suffix} MB`);
      }
    });
    response.pipe(out);
    out.on('finish', () => out.close(() => resolve(received)));
    out.on('error', reject);
    response.on('error', reject);
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function ensureNodeRuntime() {
  if (ENV.DSH_NODE_BIN) {
    const nodeBin = path.resolve(ENV.DSH_NODE_BIN);
    log(`using DSH_NODE_BIN=${nodeBin}`);
    return { nodeBin, pathDir: path.dirname(nodeBin), bootstrapped: false };
  }
  if (nodeVersionAtLeast(process.versions.node, [24, 9, 0])) {
    return { nodeBin: process.execPath, pathDir: path.dirname(process.execPath), bootstrapped: false };
  }
  if (process.platform !== 'linux') {
    log(`node ${process.versions.node} is older than 24.9 and auto-bootstrap only supports linux; set DSH_NODE_BIN`, 'host:err');
    return { nodeBin: process.execPath, pathDir: path.dirname(process.execPath), bootstrapped: false };
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const runtimes = path.join(CONFIG.dshHome, 'runtimes');
  try {
    for (const name of fs.readdirSync(runtimes)) {
      if (!/^node-v24\./.test(name)) continue;
      const candidate = path.join(runtimes, name, 'bin', 'node');
      if (fs.existsSync(candidate)) {
        log(`reusing Node runtime ${candidate}`);
        return { nodeBin: candidate, pathDir: path.dirname(candidate), bootstrapped: true };
      }
    }
  } catch {}
  log(`node ${process.versions.node} < 24.9.0; downloading a Node 24 runtime into ${runtimes}`, 'host');
  const index = JSON.parse(await fetchText('https://nodejs.org/dist/index.json'));
  const release = Array.isArray(index) ? index.find((entry) => String(entry.version).startsWith('v24.')) : undefined;
  if (!release) throw new Error('nodejs.org index has no v24 release');
  const version = release.version;
  const file = `node-${version}-linux-${arch}.tar.gz`;
  const base = `https://nodejs.org/dist/${version}`;
  fs.mkdirSync(runtimes, { recursive: true });
  const archive = path.join(runtimes, file);
  if (!fs.existsSync(archive)) await fetchToFile(`${base}/${file}`, archive);
  try {
    const sums = await fetchText(`${base}/SHASUMS256.txt`);
    const row = sums.split('\n').find((line) => line.trim().endsWith(` ${file}`));
    if (row) {
      const expected = row.trim().split(/\s+/)[0];
      const actual = await sha256File(archive);
      if (expected !== actual) {
        fs.rmSync(archive, { force: true });
        throw new Error(`sha256 mismatch for ${file}`);
      }
      log(`node ${version} checksum ok`);
    }
  } catch (error) {
    if (/sha256 mismatch/.test(error.message)) throw error;
    log(`node checksum verification skipped: ${error.message}`, 'host:err');
  }
  log(`extracting ${file}`);
  const result = await runCommand('tar', ['-xzf', archive, '-C', runtimes], { tag: 'node' });
  if (result.code !== 0) throw new Error(`tar failed: ${result.err.trim().slice(-300)}`);
  const dir = path.join(runtimes, `node-${version}-linux-${arch}`);
  const nodeBin = path.join(dir, 'bin', 'node');
  if (!fs.existsSync(nodeBin)) throw new Error('node binary missing after extraction');
  try {
    fs.rmSync(archive, { force: true });
  } catch {}
  log(`Node runtime ready: ${nodeBin}`);
  return { nodeBin, pathDir: path.dirname(nodeBin), bootstrapped: true };
}

async function ensurePnpm(runtime) {
  const toolsDir = path.join(CONFIG.dshHome, 'runtimes', 'tools');
  const binDir = path.join(toolsDir, 'node_modules', '.bin');
  const localBin = path.join(binDir, IS_WIN ? 'pnpm.cmd' : 'pnpm');
  if (fs.existsSync(localBin)) return { binDir, version: null };
  const system = spawnSync('pnpm', ['--version'], { env: runtimeEnv(runtime), encoding: 'utf8', windowsHide: true });
  if (system.status === 0 && String(system.stdout || '').trim()) {
    const version = String(system.stdout).trim();
    log(`using system pnpm ${version}`);
    return { binDir: null, version };
  }
  log(`pnpm not found; installing pnpm@${CONFIG.pnpmVersion} into ${toolsDir}`, 'host');
  fs.mkdirSync(toolsDir, { recursive: true });
  const npm = npmInvocation(runtime);
  const result = await runCommand(
    npm.command,
    [...npm.prefix, 'install', '--prefix', toolsDir, '--no-audit', '--no-fund', '--no-save', `pnpm@${CONFIG.pnpmVersion}`],
    { cwd: toolsDir, env: runtimeEnv(runtime), tag: 'pnpm' },
  );
  if (result.code !== 0 || !fs.existsSync(localBin)) {
    log('pnpm install failed; plugin installation from the web UI may be unavailable', 'host:err');
    return { binDir: null, version: null };
  }
  log(`pnpm installed: ${localBin}`);
  const probe = spawnSync(localBin, ['--version'], { env: runtimeEnv(runtime), encoding: 'utf8', windowsHide: true, shell: IS_WIN });
  return { binDir, version: String(probe.stdout || '').trim() || null };
}

function nativeMarkerPath(runtime, nodeVersion) {
  return path.join(CONFIG.dshHome, 'runtimes', `.native-${nodeVersion}-${CONFIG.dshVersion}`.replace(/[^\w.-]/g, '_'));
}

function hasNativeBuilds() {
  const modules = path.join(CONFIG.workspace, 'node_modules');
  const probes = ['node-pty/build/Release/pty.node', 'node-pty/prebuilds', 'koffi/build'];
  return probes.some((probe) => fs.existsSync(path.join(modules, probe)));
}

async function approveInstallScripts(npm, runtime) {
  for (const args of [
    [...npm.prefix, 'approve-scripts', '--all'],
    [...npm.prefix, 'install-scripts', 'approve', '--all'],
  ]) {
    const result = await runCommand(npm.command, args, { cwd: CONFIG.workspace, env: runtimeEnv(runtime), tag: 'npm' });
    if (result.code === 0) return true;
  }
  return false;
}

async function ensureNativeModules(runtime, nodeVersion) {
  const marker = nativeMarkerPath(runtime, nodeVersion);
  if (fs.existsSync(marker)) return;
  const dshBin = await resolveDsh();
  if (!dshBin) return;
  const npm = npmInvocation(runtime);
  if (!hasNativeBuilds()) {
    log('native modules look missing (npm may have skipped install scripts); approving and rebuilding');
    await approveInstallScripts(npm, runtime);
  }
  const rebuild = await runCommand(npm.command, [...npm.prefix, 'rebuild', '--prefix', CONFIG.workspace, '--no-audit', '--no-fund'], {
    cwd: CONFIG.workspace,
    env: runtimeEnv(runtime),
    tag: 'npm',
  });
  if (rebuild.code !== 0) {
    log('npm rebuild failed; DSH may still start if the missing module is optional', 'host:err');
    return;
  }
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
  } catch {}
}

async function ensureDsh(runtime) {
  let bin = await resolveDsh();
  if (bin) return bin;
  if (!CONFIG.autoInstall) {
    throw new Error(
      'dsh not found. Set DSH_BIN, install @deepseek-ai/dsh into ' + CONFIG.workspace + ', or set DSH_AUTO_INSTALL=1',
    );
  }
  log(`dsh not found; installing @deepseek-ai/dsh@${CONFIG.dshVersion} into ${CONFIG.workspace}`);
  const npm = npmInvocation(runtime);
  const result = await runCommand(
    npm.command,
    [...npm.prefix, 'install', '--prefix', CONFIG.workspace, '--no-save', '--no-package-lock', '--omit=dev', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${CONFIG.dshVersion}`],
    { cwd: CONFIG.workspace, env: runtimeEnv(runtime, { npm_config_update_notifier: 'false' }), tag: 'npm' },
  );
  if (result.code !== 0) {
    throw new Error(`npm install failed with code ${result.code}: ${result.err.trim().split('\n').slice(-6).join(' | ')}`);
  }
  if (/allow-scripts|install scripts not yet covered/i.test(result.out + result.err) ) {
    log('approving dependency install scripts so native modules build (npm 11/12 policy)', 'host');
    await approveInstallScripts(npm, runtime);
    const rebuild = await runCommand(npm.command, [...npm.prefix, 'rebuild', '--prefix', CONFIG.workspace, '--no-audit', '--no-fund'], {
      cwd: CONFIG.workspace,
      env: runtimeEnv(runtime),
      tag: 'npm',
    });
    if (rebuild.code !== 0) log('npm rebuild after install failed; native modules may be missing', 'host:err');
  }
  bin = await resolveDsh();
  if (!bin) throw new Error('npm install finished but @deepseek-ai/dsh/lib/bin.js was not found');
  return bin;
}

async function startDsh() {
  if (state.phase === 'starting' || state.phase === 'running' || state.phase === 'ready') return;
  state.phase = 'starting';
  state.stopping = false;
  try {
    const runtime = await ensureNodeRuntime();
    const bin = await ensureDsh(runtime);
    const pnpm = await ensurePnpm(runtime);
    const probe = spawnSync(runtime.nodeBin, ['-v'], { encoding: 'utf8', windowsHide: true });
    state.nodeVersion = String(probe.stdout || '').trim() || process.versions.node;
    state.pnpmVersion = pnpm.version;
    try {
      await ensureNativeModules(runtime, state.nodeVersion);
    } catch (error) {
      log(`native module preparation failed: ${error.message}`, 'host:err');
    }
    const port = await pickInternalPort();
    state.internalPort = port;
    const heapMb = CONFIG.memLimitMb > 0 ? Math.max(512, Math.floor(CONFIG.memLimitMb * 0.75)) : 0;
    const nodeOptions = [ENV.NODE_OPTIONS || '', heapMb > 0 ? `--max-old-space-size=${heapMb}` : ''].filter(Boolean).join(' ');
    const args = [bin, 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open', ...CONFIG.dshExtraArgs];
    const pathValue = [pnpm.binDir, runtime.pathDir, ENV.PATH || ''].filter(Boolean).join(IS_WIN ? ';' : ':');
    log(`starting dsh: node=${state.nodeVersion} (${runtime.nodeBin}) pnpm=${pnpm.binDir ?? state.pnpmVersion ?? 'system'} bin=${bin}`);
    const child = spawn(runtime.nodeBin, args, {
      cwd: CONFIG.workspace,
      env: {
        ...ENV,
        PATH: pathValue,
        Path: pathValue,
        HOME,
        DSH_HOME: CONFIG.dshHome,
        TMPDIR: CONFIG.tmpDir,
        TMP: CONFIG.tmpDir,
        TEMP: CONFIG.tmpDir,
        NODE_OPTIONS: nodeOptions,
        CI: ENV.CI || '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
    });
    state.child = child;
    state.pid = child.pid ?? null;
    state.startedAt = Date.now();
    state.readyAt = 0;
    state.exitCode = null;

    let outBuf = '';
    let errBuf = '';
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString();
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const line of lines) {
        log(line, 'dsh');
        const match = line.match(/dsh web:\s+(https?:\/\/\S+)/);
        if (match) {
          state.launchUrl = match[1];
          try {
            state.token = new URL(match[1]).searchParams.get('token');
          } catch {
            state.token = null;
          }
          log(`launch token captured (${state.token ? 'ok' : 'missing'})`);
          if (state.token) announce();
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk.toString();
      const lines = errBuf.split('\n');
      errBuf = lines.pop() ?? '';
      for (const line of lines) log(line, 'dsh:err');
    });
    child.on('error', (error) => log(`spawn error: ${error.message}`, 'host:err'));
    child.on('exit', (code, signal) => {
      if (outBuf.trim()) {
        log(outBuf, 'dsh');
        outBuf = '';
      }
      if (errBuf.trim()) {
        log(errBuf, 'dsh:err');
        errBuf = '';
      }
      state.exitCode = code;
      state.pid = null;
      state.child = null;
      state.readyAt = 0;
      const intentional = state.stopping || state.phase === 'stopping';
      state.phase = intentional ? 'idle' : 'crashed';
      state.token = null;
      state.announced = null;
      log(`dsh exited code=${code} signal=${signal ?? 'none'} intentional=${intentional}`, 'host');
      if (!intentional && !state.token && Date.now() - state.startedAt < 15000) {
        log(
          'hint: dsh exited before printing its URL; Node >= 24.9.0 is required. The host auto-downloads Node 24 on Linux, or set DSH_NODE_BIN / use a Node 24 egg image.',
          'host:err',
        );
      }
      writeLastExit(intentional ? 'dsh-stop' : 'dsh-crash', { code, signal });
      if (!intentional && CONFIG.autoRestart) scheduleRestart();
    });

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && state.phase === 'starting') {
      if (await isPortFree(port)) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      state.phase = 'ready';
      state.readyAt = Date.now();
      log(`dsh is listening on 127.0.0.1:${port}`);
      announce();
      return;
    }
    if (state.phase === 'starting') {
      state.phase = 'running';
      log('dsh readiness probe timed out; keeping the process alive');
      announce();
    }
  } catch (error) {
    state.phase = 'crashed';
    log(`start failed: ${error.message}`, 'host:err');
    if (CONFIG.autoRestart) scheduleRestart();
  }
}

let restartTimer = null;
function scheduleRestart() {
  if (restartTimer) return;
  if (state.restarts >= 5) {
    log('auto-restart limit reached (5); waiting for manual start', 'host');
    return;
  }
  const delay = Math.min(30_000, 1_000 * 2 ** state.restarts);
  state.restarts += 1;
  log(`restarting dsh in ${delay}ms (attempt ${state.restarts})`, 'host');
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startDsh();
  }, delay);
}

function killTree(signal) {
  const pid = state.pid;
  if (!pid) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

async function stopDsh(reason = 'manual') {
  const child = state.child;
  if (!child) {
    state.phase = 'idle';
    return;
  }
  state.phase = 'stopping';
  state.stopping = true;
  log(`stopping dsh (${reason})`, 'host');
  const exited = new Promise((resolve) => child.once('exit', resolve));
  killTree('SIGTERM');
  const timer = new Promise((resolve) => setTimeout(resolve, 8_000));
  await Promise.race([exited, timer]);
  if (state.child) {
    log('dsh did not exit in 8s; sending SIGKILL', 'host');
    killTree('SIGKILL');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);
  }
  state.phase = 'idle';
  state.stopping = false;
}

async function restartDsh(reason) {
  await stopDsh(reason);
  state.restarts = 0;
  await startDsh();
}

function announce() {
  if (!state.token) {
    log(`打开: http://<节点IP>:${CONFIG.publicPort}/ (token 尚未就绪，见后续日志)`, 'host');
    return;
  }
  if (state.announced === state.token) return;
  state.announced = state.token;
  const base = `http://<节点IP>:${CONFIG.publicPort}`;
  log(`打开: ${base}/?token=${state.token}`, 'host', { raw: true });
  log(`控制台: ${base}/__host?token=${state.token}`, 'host', { raw: true });
  const local = state.launchUrl || `${base}/?token=${state.token}`;
  fsp.writeFile(path.join(CONFIG.dshHome, 'web-url.txt'), `${local}\n`, { mode: 0o600 }).catch(() => {});
}

async function walkFiles(root, maxAgeMs, stats, depth = 0) {
  if (depth > 8) return;
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkFiles(target, maxAgeMs, stats, depth + 1);
      if (stats.removeEmptyDirs) {
        try {
          await fsp.rmdir(target);
        } catch {}
      }
    } else if (entry.isFile()) {
      try {
        const stat = await fsp.stat(target);
        if (Date.now() - stat.mtimeMs > maxAgeMs) {
          await fsp.unlink(target);
          stats.files += 1;
          stats.bytes += stat.size;
        }
      } catch {}
    }
  }
}

async function dirSizeMb(dir) {
  if (!IS_WIN) {
    return new Promise((resolve) => {
      const child = spawn('du', ['-sm', dir], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.on('error', () => resolve(null));
      child.on('close', () => {
        const match = out.match(/^(\d+)/);
        resolve(match ? Number(match[1]) : null);
      });
    });
  }
  const stats = { files: 0, bytes: 0, removeEmptyDirs: false };
  await walkFiles(dir, Number.MAX_SAFE_INTEGER, stats);
  return Math.round(stats.bytes / 1048576);
}

async function dirSizeBytes(dir) {
  const stats = { files: 0, bytes: 0, removeEmptyDirs: false };
  await walkFiles(dir, Number.MAX_SAFE_INTEGER, stats);
  return stats.bytes;
}

async function pruneTopLevel(dir, patterns, maxAgeMs, stats) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!patterns.some((pattern) => pattern.test(entry.name))) continue;
    const target = path.join(dir, entry.name);
    try {
      const stat = await fsp.stat(target);
      if (Date.now() - stat.mtimeMs <= maxAgeMs) continue;
      const size = stat.isDirectory() ? await dirSizeBytes(target) : stat.size;
      await fsp.rm(target, { recursive: true, force: true });
      stats.files += 1;
      stats.bytes += size;
    } catch {}
  }
}

async function pruneSubprocessSpill(stats) {
  const age = Math.max(1, CONFIG.subprocessMaxAgeMin) * 60_000;
  await pruneTopLevel(CONFIG.tmpDir, [/^dsh-subprocess-/, /^dsh-workspace-changes-/, /^dsh-ssh-/, /^dsh-spill/], age, stats);
}

function dfRows(args) {
  return new Promise((resolve) => {
    const child = spawn('df', args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', () => resolve([]));
    child.on('close', () => resolve(out.split('\n').slice(1).filter((line) => line.trim())));
  });
}

async function dfOne(target) {
  const space = await dfRows(['-Pk', target]);
  if (!space.length) return null;
  const columns = space[0].trim().split(/\s+/);
  const freeKb = Number(columns[3]);
  let inodeFreePct = null;
  const inodes = await dfRows(['-P', '-i', target]);
  if (inodes.length) {
    const fields = inodes[0].trim().split(/\s+/);
    const total = Number(fields[1]);
    const free = Number(fields[3]);
    if (Number.isFinite(total) && total > 0 && Number.isFinite(free)) inodeFreePct = Math.round((free / total) * 100);
  }
  return {
    target,
    freeMb: Number.isFinite(freeKb) ? Math.round(freeKb / 1024) : null,
    inodeFreePct,
  };
}

async function diskSample() {
  if (IS_WIN) return [];
  const rows = [];
  for (const target of ['/', CONFIG.dshHome, CONFIG.tmpDir]) {
    try {
      const row = await dfOne(target);
      if (row) rows.push(row);
    } catch {}
  }
  return rows;
}

async function runCleanup(reason = 'scheduled', aggressive = false) {
  const factor = aggressive ? 4 : 1;
  const hour = 3_600_000;
  const stats = { files: 0, bytes: 0, removeEmptyDirs: true, targets: [], npmCache: false };
  const targets = [
    { name: 'cache', dir: path.join(CONFIG.dshHome, 'cache'), ttl: CONFIG.cacheTtlH * hour },
    { name: 'logs', dir: path.join(CONFIG.dshHome, 'logs'), ttl: CONFIG.logTtlH * hour },
    { name: 'tmp', dir: CONFIG.tmpDir, ttl: CONFIG.tmpTtlH * hour },
    { name: 'attachments/v1/tmp', dir: path.join(CONFIG.dshHome, 'attachments', 'v1', 'tmp'), ttl: CONFIG.tmpTtlH * hour },
    { name: 'session-purge-trash', dir: path.join(CONFIG.dshHome, 'session-purge-trash'), ttl: CONFIG.tmpTtlH * hour },
  ];
  if (CONFIG.sessionTtlH > 0) {
    targets.push({ name: 'sessions', dir: path.join(CONFIG.dshHome, 'sessions'), ttl: CONFIG.sessionTtlH * hour });
  }
  for (const target of targets) {
    if (!target.ttl) continue;
    const before = stats.files;
    await walkFiles(target.dir, Math.max(hour, target.ttl / factor), stats);
    if (stats.files > before) stats.targets.push(target.name);
  }
  const stale = { files: 0, bytes: 0, removeEmptyDirs: false };
  await pruneTopLevel(CONFIG.workspace, [/^\.tmp$/, /^\.tmpdir$/, /^\.staging-/], 60 * 60_000, stale);
  stats.files += stale.files;
  stats.bytes += stale.bytes;
  if (stale.files) stats.targets.push('workspace-tmp');

  const tmpMb = await dirSizeMb(CONFIG.tmpDir);
  const disks = await diskSample();
  const freeValues = disks.map((row) => row.freeMb).filter((value) => value !== null);
  const minFree = freeValues.length ? Math.min(...freeValues) : null;
  const pressure =
    (tmpMb !== null && tmpMb > CONFIG.tempWarnMb) || (minFree !== null && minFree < CONFIG.minFreeMb);
  if (pressure) {
    const spill = { files: 0, bytes: 0, removeEmptyDirs: true };
    await pruneSubprocessSpill(spill);
    stats.files += spill.files;
    stats.bytes += spill.bytes;
    if (spill.files) stats.targets.push('dsh-subprocess');
  }

  const npmCache = path.join(HOME, '.npm', '_cacache');
  const npmMb = await dirSizeMb(npmCache);
  if (npmMb !== null && npmMb > 2048) {
    try {
      await fsp.rm(npmCache, { recursive: true, force: true });
      stats.npmCache = true;
      log(`cleared npm cache (${npmMb} MB)`, 'clean');
    } catch {}
  }

  const diskMb = await dirSizeMb(CONFIG.dshHome);
  state.lastDiskMb = diskMb;
  state.lastTempMb = tmpMb;
  state.lastFreeMb = minFree;
  state.lastDisks = disks;
  state.lastCleanup = {
    at: new Date().toISOString(),
    reason,
    aggressive,
    files: stats.files,
    mb: Math.round(stats.bytes / 1048576),
    targets: stats.targets,
    npmCache: stats.npmCache,
    dshHomeMb: diskMb,
    tempMb: tmpMb,
    freeMb: minFree,
  };
  log(
    `cleanup(${reason}${aggressive ? ',aggressive' : ''}): removed ${stats.files} files / ${Math.round(stats.bytes / 1048576)} MB; dsh home ${diskMb ?? '?'} MB; free ${minFree ?? '?'} MB`,
    'clean',
  );
  return state.lastCleanup;
}

async function childRssMb() {
  if (!state.pid || process.platform !== 'linux') return null;
  try {
    const text = await fsp.readFile(`/proc/${state.pid}/status`, 'utf8');
    const match = text.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

function startGuards() {
  setInterval(async () => {
    const rss = await childRssMb();
    state.lastRssMb = rss;
    if (rss === null) return;
    if (CONFIG.memLimitMb > 0 && rss > CONFIG.memLimitMb * 0.95 && Date.now() - state.startedAt > 120_000) {
      log(`memory guard: rss ${rss} MB exceeds ${CONFIG.memLimitMb} MB limit; restarting dsh`, 'guard');
      restartDsh('memory-guard');
    }
  }, 30_000).unref();

  const sample = async () => {
    const disks = await diskSample();
    const frees = disks.map((row) => row.freeMb).filter((value) => value !== null);
    state.lastDisks = disks;
    state.lastFreeMb = frees.length ? Math.min(...frees) : null;
    state.lastTempMb = await dirSizeMb(CONFIG.tmpDir);
    return state.lastTempMb;
  };

  const tick = async (reason) => {
    try {
      const tmpMb = await sample();
      const lowFree = state.lastFreeMb !== null && state.lastFreeMb < CONFIG.minFreeMb;
      const bigTemp = tmpMb !== null && tmpMb > CONFIG.tempWarnMb;
      const bigHome = CONFIG.diskLimitMb > 0 && state.lastDiskMb !== null && state.lastDiskMb > CONFIG.diskLimitMb * 0.9;
      await runCleanup(lowFree || bigTemp || bigHome ? 'disk-pressure' : reason, lowFree || bigTemp || bigHome);
    } catch (error) {
      log(`cleanup failed: ${error.message}`, 'host:err');
    }
  };
  setTimeout(() => tick('startup'), 60_000).unref();
  setInterval(() => tick('scheduled'), Math.max(5, CONFIG.cleanIntervalMin) * 60_000).unref();
  setInterval(() => sample().catch(() => {}), 5 * 60_000).unref();
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function gatePage(req, res, message = '') {
  const body = `
<main>
  <h1>DSH 云小主机</h1>
  <p class="hint">这个端口只服务 DeepSeek Harness。启动令牌只显示在翼龙面板控制台，不在公网页面公开。</p>
  <form method="get" action="/" class="row">
    <input name="token" placeholder="粘贴控制台里的 token" autocomplete="off" spellcheck="false">
    <button class="primary" type="submit">进入 DSH</button>
  </form>
  ${message ? `<p class="warn">${escapeHtml(message)}</p>` : ''}
  <p class="hint">在面板控制台找到 <span class="mono">打开: http://&lt;节点IP&gt;:端口/?token=...</span> 这一行；token 随 DSH 重启更新。</p>
  <p class="hint">控制台入口：<span class="mono">/__host?token=...</span></p>
</main>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(shell('DSH 云小主机', body));
}

function controlLogin(req, res, message = '') {
  const body = `
<main>
  <h1>DSH 云小主机控制台</h1>
  <p class="hint">需要控制令牌（与 DSH 启动令牌相同，见面板控制台）。</p>
  <form method="get" action="/__host" class="row">
    <input name="token" placeholder="粘贴 token" autocomplete="off" spellcheck="false">
    <button class="primary" type="submit">进入控制台</button>
  </form>
  ${message ? `<p class="warn">${escapeHtml(message)}</p>` : ''}
</main>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(shell('DSH 云小主机控制台', body));
}

function shell(title, body, script = '') {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0b0e14;color:#d7dce5;font:14px/1.6 ui-sans-serif,system-ui,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;padding:32px}
main{width:min(880px,100%)}
h1{font-size:22px;margin:0 0 12px;font-weight:600;letter-spacing:.2px}
p{margin:8px 0;color:#9aa4b2}
a{color:#7aa2ff}
.btn{display:inline-block;padding:8px 14px;border-radius:8px;background:#2f6bff;color:#fff;text-decoration:none;font-weight:600}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#8b94a3;word-break:break-all}
.warn{color:#ffb454}
.hint{font-size:12px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:14px 0}
button{padding:8px 14px;border-radius:8px;border:1px solid #2a3140;background:#151a24;color:#d7dce5;cursor:pointer;font-weight:600}
button.primary{background:#2f6bff;border-color:#2f6bff;color:#fff}
button:disabled{opacity:.45;cursor:not-allowed}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:14px 0}
.card{background:#111621;border:1px solid #1f2633;border-radius:10px;padding:10px 12px}
.card b{display:block;font-size:11px;color:#76808f;font-weight:600;text-transform:uppercase;letter-spacing:.6px}
.card span{font-size:15px}
pre{margin:14px 0 0;padding:12px;height:320px;overflow:auto;background:#0d1119;border:1px solid #1f2633;border-radius:10px;font:12px/1.55 ui-monospace,Consolas,monospace;color:#a9b4c4;white-space:pre-wrap}
input{flex:1;min-width:240px;padding:9px 12px;border-radius:8px;border:1px solid #2a3140;background:#0d1119;color:#d7dce5;font:13px ui-monospace,Consolas,monospace}
input:focus{outline:none;border-color:#2f6bff}
</style></head>
<body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;
}

function controlPage(req, res) {
  const body = `
<main>
  <h1>DSH 云小主机控制台</h1>
  <div class="grid">
    <div class="card"><b>状态</b><span id="phase">-</span></div>
    <div class="card"><b>PID</b><span id="pid">-</span></div>
    <div class="card"><b>内部端口</b><span id="iport">-</span></div>
    <div class="card"><b>内存上限</b><span id="mem">-</span></div>
    <div class="card"><b>磁盘上限</b><span id="disk">-</span></div>
    <div class="card"><b>DSH 目录</b><span id="dh" class="mono">-</span></div>
  </div>
  <div class="row">
    <button id="bstart" class="primary">启动</button>
    <button id="bstop">停止</button>
    <button id="brestart">重启</button>
    <button id="bclean">立即清理临时文件</button>
    <a id="entry" href="#" target="_blank" rel="noopener">打开 DSH</a>
  </div>
  <p id="msg" class="hint"></p>
  <pre id="log"></pre>
</main>`;
  const script = `
var $ = function (id) { return document.getElementById(id); };
function fmt(n) { return n === null || n === undefined ? '-' : String(n); }
function setMsg(t) { $('msg').textContent = t || ''; }
function render(s) {
  $('phase').textContent = s.phase;
  $('pid').textContent = fmt(s.pid);
  $('iport').textContent = fmt(s.internalPort);
  $('mem').textContent = s.memLimitMb + ' MB';
  $('disk').textContent = s.diskLimitMb + ' MB';
  $('dh').textContent = s.dshHome;
  var busy = s.phase === 'starting' || s.phase === 'stopping';
  $('bstart').disabled = busy || s.phase === 'ready' || s.phase === 'running';
  $('bstop').disabled = !(s.phase === 'ready' || s.phase === 'running' || s.phase === 'starting');
  $('brestart').disabled = busy;
  if (s.entryUrl) { $('entry').href = s.entryUrl; $('entry').style.display = ''; } else { $('entry').style.display = 'none'; }
  if (s.lastCleanup) setMsg('上次清理: ' + s.lastCleanup.at + '，删除 ' + s.lastCleanup.files + ' 个文件 / ' + s.lastCleanup.mb + ' MB');
}
function refresh() { fetch('/__host/api/status').then(function (r) { return r.json(); }).then(render).catch(function () {}); }
function act(path) {
  setMsg('执行中...');
  fetch(path, { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) {
    setMsg(d.error ? ('失败: ' + d.error) : '完成');
    refresh();
  }).catch(function (e) { setMsg('失败: ' + e); });
}
$('bstart').onclick = function () { act('/__host/api/start'); };
$('bstop').onclick = function () { act('/__host/api/stop'); };
$('brestart').onclick = function () { act('/__host/api/restart'); };
$('bclean').onclick = function () { act('/__host/api/cleanup'); };
var logEl = $('log');
function append(text) {
  logEl.textContent += text + '\\n';
  if (logEl.textContent.length > 200000) logEl.textContent = logEl.textContent.slice(-120000);
  logEl.scrollTop = logEl.scrollHeight;
}
fetch('/__host/api/logs').then(function (r) {
  if (!r.body) return;
  var reader = r.body.getReader();
  var dec = new TextDecoder();
  var buf = '';
  function pump() {
    reader.read().then(function (x) {
      if (x.done) return;
      buf += dec.decode(x.value, { stream: true });
      var parts = buf.split('\\n\\n');
      buf = parts.pop();
      parts.forEach(function (block) {
        var line = block.split('\\n').filter(function (l) { return l.indexOf('data: ') === 0; })[0];
        if (!line) return;
        try { var e = JSON.parse(line.slice(6)); append('[' + e.tag + '] ' + e.line); } catch (_) {}
      });
      pump();
    });
  }
  pump();
});
refresh();
setInterval(refresh, 3000);`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(shell('DSH 云小主机控制台', body, script));
}

function statusPayload(req, authed) {
  const host = req.headers.host || `127.0.0.1:${CONFIG.publicPort}`;
  const payload = {
    ok: true,
    phase: state.phase,
    pid: state.pid,
    internalPort: state.internalPort,
    publicPort: CONFIG.publicPort,
    ready: state.phase === 'ready' || state.phase === 'running',
    uptimeSec: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    restarts: state.restarts,
    exitCode: state.exitCode,
    memLimitMb: CONFIG.memLimitMb,
    diskLimitMb: CONFIG.diskLimitMb,
    diskLimitMode: CONFIG.diskLimitMb > 0 ? 'fixed' : 'auto',
    nodeVersion: state.nodeVersion,
    pnpmVersion: state.pnpmVersion,
    rssMb: state.lastRssMb,
    dshHome: CONFIG.dshHome,
    workspace: CONFIG.workspace,
    lastCleanup: state.lastCleanup,
    diskUsedMb: state.lastDiskMb,
    tempUsedMb: state.lastTempMb,
    freeMb: state.lastFreeMb,
    disks: state.lastDisks ?? [],
    tempWarnMb: CONFIG.tempWarnMb,
    minFreeMb: CONFIG.minFreeMb,
  };
  if (authed) {
    payload.entryUrl = state.token ? `http://${host}/?token=${encodeURIComponent(state.token)}` : null;
    payload.controlUrl = state.token ? `http://${host}/__host?token=${encodeURIComponent(state.token)}` : null;
  }
  return payload;
}

async function handleControl(req, res, url) {
  if (url.pathname === '/__host/healthz') {
    return json(res, 200, { ok: true, phase: state.phase, ready: state.phase === 'ready' || state.phase === 'running' });
  }
  if (url.pathname === '/__host/api/status') {
    return json(res, 200, statusPayload(req, isAuthed(req, url)));
  }
  const authed = isAuthed(req, url);
  if (!authed) {
    if (url.pathname === '/__host' || url.pathname === '/__host/') {
      return controlLogin(req, res, url.searchParams.has('token') ? '令牌无效或已随 DSH 重启更新' : '');
    }
    return json(res, 401, { ok: false, error: '需要控制令牌：/__host?token=...' });
  }
  if (url.pathname === '/__host' || url.pathname === '/__host/') {
    const secret = controlSecret();
    res.setHeader('set-cookie', `dsh_host=${hashSecret(secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return controlPage(req, res);
  }
  if (url.pathname === '/__host/api/logs') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0;
    for (const entry of logs) {
      if (entry.seq > since) res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry)}\n\n`);
    }
    logStreams.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {}
    }, 15_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      logStreams.delete(res);
    });
    return;
  }
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
  if (url.pathname === '/__host/api/start') {
    if (state.child) return json(res, 409, { ok: false, error: 'already running' });
    state.restarts = 0;
    startDsh();
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/__host/api/stop') {
    await stopDsh('control');
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/__host/api/restart') {
    restartDsh('control');
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/__host/api/cleanup') {
    const stats = await runCleanup('manual', false);
    return json(res, 200, { ok: true, cleanup: stats });
  }
  return json(res, 404, { ok: false, error: 'not found' });
}

function proxyHttp(req, res) {
  if (!state.internalPort) {
    return json(res, 503, { ok: false, error: 'DSH 尚未启动' });
  }
  const headers = rewriteHeaders(req.headers);
  headers['x-forwarded-for'] = req.socket.remoteAddress || '';
  headers['x-forwarded-proto'] = 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: state.internalPort,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
    },
    (pres) => {
      res.writeHead(pres.statusCode || 502, pres.headers);
      pres.pipe(res);
      pres.on('error', () => res.destroy());
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) json(res, 502, { ok: false, error: `upstream: ${error.message}` });
    else res.destroy();
  });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}

function proxyUpgrade(req, socket, head) {
  if (!state.internalPort) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }
  const target = net.connect(state.internalPort, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      let value = req.rawHeaders[i + 1];
      const lower = name.toLowerCase();
      if (lower === 'host') value = loopbackAuthority();
      else if (lower === 'origin') value = `http://${loopbackAuthority()}`;
      else if (lower === 'referer') {
        try {
          const ref = new URL(value);
          value = `http://${loopbackAuthority()}${ref.pathname}${ref.search}`;
        } catch {
          value = `http://${loopbackAuthority()}/`;
        }
      }
      lines.push(`${name}: ${value}`);
    }
    target.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) target.write(head);
    target.pipe(socket);
    socket.pipe(target);
  });
  target.on('error', () => socket.destroy());
  socket.on('error', () => target.destroy());
  socket.on('close', () => target.destroy());
}

function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://dsh.invalid');
  if (url.pathname === '/__host/healthz') {
    return json(res, 200, { ok: true, phase: state.phase, ready: state.phase === 'ready' || state.phase === 'running' });
  }
  if (!checkBasicAuth(req, res)) return;
  if (url.pathname === '/__host' || url.pathname.startsWith('/__host/')) {
    return void handleControl(req, res, url).catch((error) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: error.message });
      else res.destroy();
    });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const tokenParam = url.searchParams.get('token');
    const hasCookie = Boolean(req.headers.cookie);
    if (tokenParam) {
      if (!state.token) return gatePage(req, res, 'DSH 尚未就绪，请稍后刷新');
      if (!safeEqual(tokenParam, state.token)) return gatePage(req, res, '令牌无效或已随 DSH 重启更新');
    } else if (!hasCookie) {
      if (CONFIG.openGate && state.token) {
        res.writeHead(302, { location: `/?token=${encodeURIComponent(state.token)}`, 'cache-control': 'no-store' });
        return res.end();
      }
      return gatePage(req, res);
    }
  }
  return proxyHttp(req, res);
}

let shuttingDown = false;
async function shutdown(signal, extra = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutdown requested (${signal})`, 'host');
  writeLastExit(`shutdown-${signal}`, extra);
  await stopDsh('shutdown');
  process.exit(0);
}

async function main() {
  console.log('');
  console.log('  DSH cloud host  ·  single public port');
  console.log(`  public   : ${CONFIG.bind}:${CONFIG.publicPort}`);
  console.log(`  internal : 127.0.0.1:${CONFIG.internalBase}+`);
  console.log(`  dsh home : ${CONFIG.dshHome}`);
  console.log(`  temp     : ${CONFIG.tmpDir}`);
  console.log(`  workspace: ${CONFIG.workspace}`);
  console.log(`  runtime  : node ${process.versions.node}`);
  const memLabel = CONFIG.memLimitMb > 0 ? `${CONFIG.memLimitMb} MB` : 'auto (不限)';
  const diskLabel = CONFIG.diskLimitMb > 0 ? `${CONFIG.diskLimitMb} MB` : 'auto (按剩余空间)';
  console.log(`  limits   : mem ${memLabel} / disk ${diskLabel}`);
  console.log('');
  log(
    `config: public=${CONFIG.bind}:${CONFIG.publicPort} dshHome=${CONFIG.dshHome} temp=${CONFIG.tmpDir} workspace=${CONFIG.workspace} node=${process.versions.node} mem=${memLabel} disk=${diskLabel} log=${CONFIG.logFile ?? 'off'}`,
  );

  await fsp.mkdir(CONFIG.dshHome, { recursive: true });
  await fsp.mkdir(CONFIG.tmpDir, { recursive: true });
  await pruneTopLevel(CONFIG.workspace, [/^\.tmp$/, /^\.tmpdir$/, /^\.staging-/], 60 * 60_000, {
    files: 0,
    bytes: 0,
    removeEmptyDirs: false,
  });
  await pruneSubprocessSpill({ files: 0, bytes: 0, removeEmptyDirs: true });

  state.lastDisks = await diskSample();
  const initialFree = state.lastDisks.map((row) => row.freeMb).filter((value) => value !== null);
  state.lastFreeMb = initialFree.length ? Math.min(...initialFree) : null;
  state.lastTempMb = await dirSizeMb(CONFIG.tmpDir);
  const server = http.createServer(handleRequest);
  server.on('upgrade', proxyUpgrade);
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(CONFIG.publicPort, CONFIG.bind, () => {
      server.removeListener('error', reject);
      resolve();
    });
  }).catch((error) => {
    log(`cannot listen on ${CONFIG.bind}:${CONFIG.publicPort}: ${error.message}`, 'host:err');
    process.exit(1);
  });

  log(`gateway listening on ${CONFIG.bind}:${CONFIG.publicPort}`, 'host');
  server.on('error', (error) => log(`server error: ${error.message}`, 'host:err'));

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (error) => {
    log(`uncaught: ${error.stack || error.message}`, 'host:err');
    shutdown('uncaughtException', { error: error.stack || error.message });
  });

  let stdinBuffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuffer += chunk;
    const lines = stdinBuffer.split('\n');
    stdinBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().toLowerCase() === 'stop') shutdown('console-stop');
    }
  });

  startGuards();
  await startDsh();
}

main();
