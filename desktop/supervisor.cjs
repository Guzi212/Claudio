const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_WAIT_MS = 18_000;
const DEFAULT_UPSTREAM_WAIT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 350;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTruthyFlag(value) {
  return ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());
}

function localApiPort(base) {
  const raw = String(base || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host) && !host.startsWith('127.')) return null;
  if (url.port) return Number(url.port) || null;
  return url.protocol === 'https:' ? 443 : 80;
}

function cleanChildEnv(sourceEnv = {}, { stripProxy = false } = {}) {
  const next = { ...sourceEnv };
  for (const key of Object.keys(next)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
      delete next[key];
    }
  }
  if (stripProxy) {
    for (const key of PROXY_ENV_KEYS) {
      delete next[key];
    }
  }
  return next;
}

function resolveQqPython(qqApiDir, platform, existsSyncImpl = fs.existsSync) {
  const venvPy = platform === 'win32'
    ? path.join(qqApiDir, '.venv', 'Scripts', 'python.exe')
    : path.join(qqApiDir, '.venv', 'bin', 'python');
  if (existsSyncImpl(venvPy)) return venvPy;
  return platform === 'win32' ? 'python' : 'python3';
}

async function isHttpReachable(url, { fetchImpl = globalThis.fetch, timeoutMs = 1500 } = {}) {
  if (typeof fetchImpl !== 'function') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetchImpl(url, { method: 'GET', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHttp(url, {
  timeoutMs = DEFAULT_WAIT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHttpReachable(url, { fetchImpl })) return true;
    await sleepImpl(intervalMs);
  }
  return false;
}

function defaultKillChild(child, platform = process.platform) {
  if (!child || child.killed) return;
  if (platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch { /* fallback below */ }
  }
  try { child.kill(); } catch { /* ignore */ }
}

function createSupervisor({
  projectRoot = path.resolve(__dirname, '..'),
  env = process.env,
  port = Number(env.PORT) || 8080,
  kugouApiBase = env.KUGOU_API_BASE || 'http://127.0.0.1:33400',
  kugouApiDir = path.resolve(projectRoot, env.KUGOU_API_DIR || '../KuGouMusicApi'),
  kugouProxy = String(env.KUGOU_PROXY || '').trim(),
  skipKugou = isTruthyFlag(env.CLAUDIO_SKIP_KUGOU),
  neteaseApiBase = String(env.NETEASE_API_BASE || '').trim(),
  neteaseApiDir = path.resolve(projectRoot, env.NETEASE_API_DIR || '../NeteaseCloudMusicApiEnhanced'),
  skipNetease = isTruthyFlag(env.CLAUDIO_SKIP_NETEASE),
  qqApiBase = String(env.QQ_API_BASE || '').trim(),
  qqApiDir = path.resolve(projectRoot, env.QQ_API_DIR || '../QQMusicApi'),
  skipQq = isTruthyFlag(env.CLAUDIO_SKIP_QQ),
  claudioDbPath = env.CLAUDIO_DB_PATH || '',
  nodeCommand = '',
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  existsSyncImpl = fs.existsSync,
  sleepImpl = sleep,
  killImpl = null,
  log = console.log,
} = {}) {
  const ownedChildren = [];
  const claudioUrl = `http://127.0.0.1:${port}`;
  const healthUrl = `${claudioUrl}/api/health`;

  async function ensureUpstream({
    skip,
    baseUrl,
    probeUrl = baseUrl,
    isPresent,
    label,
    timeoutMs = DEFAULT_UPSTREAM_WAIT_MS,
    warnOnTimeout = false,
    buildSpawn,
  }) {
    if (skip || !baseUrl) return { started: false, skipped: true };
    if (await isHttpReachable(probeUrl, { fetchImpl })) {
      return { started: false, reused: true };
    }
    const apiPort = localApiPort(baseUrl);
    if (!apiPort) {
      return { started: false, remote: true };
    }
    if (!isPresent()) {
      return { started: false, missingDir: true };
    }
    const spec = buildSpawn(apiPort);
    log(`[desktop] starting ${label} on :${apiPort}`);
    const child = spawnImpl(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: spec.shell,
      windowsHide: true,
      stdio: 'ignore',
    });
    ownedChildren.push(child);
    const ready = await waitForHttp(probeUrl, { timeoutMs, fetchImpl, sleepImpl });
    if (!ready && warnOnTimeout) {
      log(`[desktop] ${label} did not respond at ${probeUrl} in time (continuing)`);
    }
    return { started: true, ready };
  }

  function npmStartSpec(cwd, childEnv) {
    return {
      cmd: platform === 'win32' ? 'npm.cmd start' : 'npm',
      args: platform === 'win32' ? [] : ['start'],
      cwd,
      env: childEnv,
      shell: platform === 'win32',
    };
  }

  function ensureKugou() {
    return ensureUpstream({
      skip: skipKugou,
      baseUrl: kugouApiBase,
      isPresent: () => existsSyncImpl(path.join(kugouApiDir, 'package.json')),
      label: 'KuGouMusicApi',
      timeoutMs: 12_000,
      // 剥掉宿主代理 env（如 Clash socks5:// ALL_PROXY），防止 KuGouMusicApi 的 axios
      // 在 /login/token 等 HTTP 接口触发 ERR_ASSERTION；显式 KUGOU_PROXY 仍通过 KUGOU_API_PROXY 透传。
      buildSpawn: kugouPort => npmStartSpec(kugouApiDir, {
        ...cleanChildEnv(env, { stripProxy: true }),
        PORT: String(kugouPort),
        HOST: '127.0.0.1',
        ...(kugouProxy ? { KUGOU_API_PROXY: kugouProxy } : {}),
      }),
    });
  }

  function ensureNetease() {
    return ensureUpstream({
      skip: skipNetease,
      baseUrl: neteaseApiBase,
      isPresent: () => existsSyncImpl(path.join(neteaseApiDir, 'package.json')),
      label: 'NeteaseApi',
      warnOnTimeout: true,
      buildSpawn: neteasePort => npmStartSpec(neteaseApiDir, {
        ...cleanChildEnv(env),
        PORT: String(neteasePort),
        HOST: '127.0.0.1',
        ENABLE_GENERAL_UNBLOCK: 'false',
      }),
    });
  }

  function ensureQq() {
    const qqServerScript = path.join(projectRoot, 'scripts', 'qq-music-server.py');
    const qqHealthUrl = qqApiBase ? `${qqApiBase.replace(/\/+$/, '')}/health` : '';
    return ensureUpstream({
      skip: skipQq,
      baseUrl: qqApiBase,
      probeUrl: qqHealthUrl,
      isPresent: () => existsSyncImpl(qqApiDir) && existsSyncImpl(qqServerScript),
      label: 'QQMusicApi wrapper',
      warnOnTimeout: true,
      // 剥掉宿主代理 env（如 Clash socks5），防止底层 niquests 缺 socks 依赖或触发腾讯风控。
      buildSpawn: qqPort => ({
        cmd: resolveQqPython(qqApiDir, platform, existsSyncImpl),
        args: [qqServerScript],
        cwd: projectRoot,
        shell: false,
        env: {
          ...cleanChildEnv(env, { stripProxy: true }),
          PORT: String(qqPort),
          HOST: '127.0.0.1',
          QQ_API_DIR: qqApiDir,
          PYTHONDONTWRITEBYTECODE: '1',
        },
      }),
    });
  }

  async function ensureClaudio() {
    if (await isHttpReachable(healthUrl, { fetchImpl })) {
      return { started: false, reused: true, url: claudioUrl };
    }

    const useElectronAsNode = !nodeCommand && Boolean(process.versions?.electron);
    const exec = nodeCommand || process.execPath;
    const childEnv = {
      ...cleanChildEnv(env),
      PORT: String(port),
      ...(claudioDbPath ? { CLAUDIO_DB_PATH: claudioDbPath } : {}),
      ...(useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    };
    log(`[desktop] starting Claudio server on ${claudioUrl}`);
    const child = spawnImpl(exec, ['--no-warnings', 'server/app.js'], {
      cwd: projectRoot,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    ownedChildren.push(child);

    const ready = await waitForHttp(healthUrl, { timeoutMs: DEFAULT_WAIT_MS, fetchImpl, sleepImpl });
    if (!ready) {
      throw new Error(`Claudio server failed to respond at ${healthUrl}`);
    }
    return { started: true, reused: false, url: claudioUrl };
  }

  async function ensureReady() {
    const [kugou, netease, qq] = await Promise.all([
      ensureKugou(),
      ensureNetease(),
      ensureQq(),
    ]);
    const claudio = await ensureClaudio();
    return { url: claudio.url, claudio, kugou, netease, qq };
  }

  function stop() {
    const killer = killImpl || (child => defaultKillChild(child, platform));
    while (ownedChildren.length) {
      const child = ownedChildren.pop();
      killer(child);
    }
  }

  return {
    claudioUrl,
    ownedChildren,
    ensureReady,
    stop,
  };
}

module.exports = {
  localApiPort,
  resolveQqPython,
  isHttpReachable,
  waitForHttp,
  createSupervisor,
};
