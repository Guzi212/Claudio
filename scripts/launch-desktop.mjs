import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

export function buildCleanDesktopEnv(sourceEnv = process.env) {
  const clean = { ...sourceEnv };
  for (const key of Object.keys(clean)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
      delete clean[key];
    }
  }
  return clean;
}

export function extractExplicitUrl(args = [], env = process.env) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--url=')) return arg.slice('--url='.length);
    if (arg === '--url' && i + 1 < args.length) return args[i + 1];
  }
  return env.CLAUDIO_SERVER_URL || '';
}

export function shouldDelegateToWindowsLauncher(args = [], { platform = process.platform, desktopName = 'Default' } = {}) {
  if (platform !== 'win32') return false;
  if (!desktopName || desktopName.toLowerCase() === 'default') return false;
  const blockedFlags = ['--verify-dump', '--foreground', '--port', '--user-data-dir', '--no-kugou'];
  for (const arg of args) {
    if (blockedFlags.some(flag => arg === flag || arg.startsWith(`${flag}=`))) {
      return false;
    }
  }
  return true;
}

function readWindowsDesktopName() {
  const probe = [
    "$t = Add-Type -PassThru -Name ClaudioDeskName -MemberDefinition '",
    '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '[DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint id);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr h, int idx, System.Text.StringBuilder sb, uint len, out uint need);',
    "';",
    '$sb = New-Object System.Text.StringBuilder 256; [uint32]$n = 0;',
    '[void]$t::GetUserObjectInformationW($t::GetThreadDesktop($t::GetCurrentThreadId()), 2, $sb, 256, [ref]$n);',
    'Write-Output $sb.ToString()',
  ].join(' ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 4000,
  });
  if (res.status !== 0) return 'Default';
  return String(res.stdout || '').trim() || 'Default';
}

function main() {
  const args = process.argv.slice(2);
  const cleanEnv = buildCleanDesktopEnv(process.env);

  if (process.platform === 'win32') {
    const desktopName = readWindowsDesktopName();
    if (shouldDelegateToWindowsLauncher(args, { platform: process.platform, desktopName })) {
      const psScript = path.join(projectRoot, 'scripts', 'open-player.ps1');
      const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript];
      const explicitUrl = extractExplicitUrl(args, cleanEnv);
      if (explicitUrl) {
        psArgs.push('-BaseUrl', explicitUrl);
      }
      const res = spawnSync('powershell.exe', psArgs, {
        cwd: projectRoot,
        env: cleanEnv,
        stdio: 'inherit',
      });
      process.exit(res.status ?? 1);
    }
  }

  const electronBin = require('electron');
  const child = spawn(electronBin, ['desktop/main.cjs', ...args], {
    cwd: projectRoot,
    env: cleanEnv,
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main();
}
