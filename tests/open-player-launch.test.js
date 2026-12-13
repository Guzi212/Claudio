import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCleanDesktopEnv,
  extractExplicitUrl,
  shouldDelegateToWindowsLauncher,
} from '../scripts/launch-desktop.mjs';

const ps1 = fs.readFileSync(path.resolve('scripts/open-player.ps1'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));

describe('open-player.ps1 桌面启动与 WinSta0\\Default 窗口校验', () => {
  it('只有显式传 -BaseUrl 才注入目标地址，且不污染调用方会话', () => {
    expect(ps1).toContain("$PSBoundParameters.ContainsKey('BaseUrl')");
    expect(ps1).not.toMatch(/^\s*\$env:CLAUDIO_SERVER_URL\s*=\s*\$BaseUrl/m);
    expect(ps1).toContain('"--url=');
    expect(ps1).toContain('envMap["CLAUDIO_SERVER_URL"] = explicitBaseUrl');
  });

  it('优先经 Explorer 桌面 ShellExecute 持久拉起，兜底显式 WinSta0\\Default 并清除 ELECTRON_RUN_AS_NODE', () => {
    expect(ps1).toContain('TryLaunchViaExplorerShell');
    expect(ps1).toContain('ShellExecute');
    expect(ps1).toContain('ELECTRON_RUN_AS_NODE');
    expect(ps1).toContain('CreateProcessW');
    expect(ps1).toContain('si.lpDesktop = "WinSta0\\\\Default"');
    expect(ps1).toContain('STARTF_USESHOWWINDOW');
    expect(ps1).toContain('SW_SHOWNORMAL');
    expect(ps1).not.toContain('CREATE_NO_WINDOW');
  });

  it('启动前清理困在非 Default 桌面的无窗 Claudio 进程，并在启动后校验真实可见窗口句柄', () => {
    expect(ps1).toContain('$existingMains = @(Get-ClaudioElectronMainProcesses)');
    expect(ps1).toContain('OpenDesktopW("Default"');
    expect(ps1).toContain('EnumDesktopWindows');
    expect(ps1).toContain('IsWindowVisible');
    expect(ps1).toContain('Chrome_WidgetWin_1');
    expect(ps1).toContain('Window verified on WinSta0\\Default');
    expect(ps1).toContain('Timed out waiting for a visible Claudio desktop window');
  });

  it('彻底移除 -Browser/-Tab 开关，若缺少 Electron 二进制直接报错而不回退任何浏览器', () => {
    expect(ps1).not.toMatch(/\$Browser|\$Tab|chrome\.exe/i);
    expect(ps1).toContain('throw "Claudio desktop binary not found');
  });
});

describe('launch-desktop.mjs 与 npm run desktop 入口', () => {
  it('package.json 的 desktop 脚本走 launch-desktop.mjs', () => {
    expect(pkg.scripts.desktop).toBe('node scripts/launch-desktop.mjs');
  });

  it('buildCleanDesktopEnv 移除任意大小写的 ELECTRON_RUN_AS_NODE 且不改原对象', () => {
    const src = { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: 'true', PORT: '8080' };
    const clean = buildCleanDesktopEnv(src);
    expect(clean.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(clean.electron_run_as_node).toBeUndefined();
    expect(clean.PORT).toBe('8080');
    expect(src.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('extractExplicitUrl 按 --url 参数优先、环境变量兜底提取目标地址', () => {
    expect(extractExplicitUrl(['--url=http://127.0.0.1:9090'], { CLAUDIO_SERVER_URL: 'http://127.0.0.1:8080' }))
      .toBe('http://127.0.0.1:9090');
    expect(extractExplicitUrl(['--url', 'http://127.0.0.1:9091'], {})).toBe('http://127.0.0.1:9091');
    expect(extractExplicitUrl([], { CLAUDIO_SERVER_URL: 'http://127.0.0.1:8080' })).toBe('http://127.0.0.1:8080');
    expect(extractExplicitUrl([], {})).toBe('');
  });

  it('shouldDelegateToWindowsLauncher 仅在 Windows 非 Default 桌面且无直连调试参数时委托 open-player.ps1', () => {
    expect(shouldDelegateToWindowsLauncher([], { platform: 'win32', desktopName: 'exebox-ABC' })).toBe(true);
    expect(shouldDelegateToWindowsLauncher(['--url=http://127.0.0.1:8080'], { platform: 'win32', desktopName: 'exebox-ABC' })).toBe(true);
    expect(shouldDelegateToWindowsLauncher([], { platform: 'win32', desktopName: 'Default' })).toBe(false);
    expect(shouldDelegateToWindowsLauncher([], { platform: 'darwin', desktopName: 'exebox-ABC' })).toBe(false);
    expect(shouldDelegateToWindowsLauncher(['--verify-dump', '/tmp/x'], { platform: 'win32', desktopName: 'exebox-ABC' })).toBe(false);
    expect(shouldDelegateToWindowsLauncher(['--foreground'], { platform: 'win32', desktopName: 'exebox-ABC' })).toBe(false);
    expect(shouldDelegateToWindowsLauncher(['--port=8090'], { platform: 'win32', desktopName: 'exebox-ABC' })).toBe(false);
  });
});
