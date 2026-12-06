# Open the Claudio desktop player (Electron native window) or explicit Chrome mode.
# PowerShell 5 compatible. Keep this file ASCII.
#
# Why desktop launch uses Win32 CreateProcessW with lpDesktop = "WinSta0\Default":
# Background agent/automation shells on Windows can run on a hidden Win32 desktop
# (e.g. WinSta0\exebox-*) and inherit ELECTRON_RUN_AS_NODE=1 from Electron hosts.
# Launching without clearing ELECTRON_RUN_AS_NODE crashes Electron in Node mode, and
# inheriting a hidden desktop traps the BrowserWindow off the user's visible desktop
# while breaking Shell_NotifyIconW (tray icon creation).
#
# Why --autoplay-policy=no-user-gesture-required (explicit -Browser/-Tab mode):
# Chrome's default autoplay policy rejects autoplay with sound when there was no
# user gesture. play() throws NotAllowedError and the media element never starts
# loading (readyState stays 0), so the page just sits on the unlock overlay.
# With this switch Chrome behaves like Edge and plays on open.
#
# --disable-backgrounding-occluded-windows: Chrome throttles media loading in a
# window it thinks is occluded (behind another window, or off-screen). Without
# this, audio readyState stays 0 while the page is covered.
#
# Uses its own profile dir so the daily Chrome profile is left alone.

param(
  [string]$BaseUrl = 'http://127.0.0.1:8080',
  [string]$ProfileDir = (Join-Path $env:LOCALAPPDATA 'Claudio\chrome-profile'),
  [switch]$Tab,
  [switch]$Browser,
  [int]$TimeoutSeconds = 20
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$electronExe = Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'
$desktopMain = Join-Path $repoRoot 'desktop\main.cjs'

if (-not $Tab -and -not $Browser) {
  if (-not (Test-Path $electronExe)) {
    throw "Claudio desktop binary not found: $electronExe. Run 'npm ci' (or 'node node_modules/electron/install.js') first."
  }
  if (-not (Test-Path $desktopMain)) {
    throw "Claudio desktop entry not found: $desktopMain"
  }

  if (-not ('ClaudioDesktopWin32' -as [type])) {
    $win32Source = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class ClaudioWindowInfo {
  public int Pid;
  public long Hwnd;
  public bool Visible;
  public bool Iconic;
  public string ClassName;
  public string Title;
  public int Left;
  public int Top;
  public int Width;
  public int Height;
}

public sealed class ClaudioLaunchResult {
  public int Pid;
  public IntPtr ProcessHandle;
}

public static class ClaudioDesktopWin32 {
  private const uint DESKTOP_READOBJECTS = 0x0001;
  private const uint DESKTOP_ENUMERATE = 0x0040;
  private const int STARTF_USESHOWWINDOW = 0x00000001;
  private const short SW_SHOWNORMAL = 1;
  private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
  private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  private const uint STILL_ACTIVE = 259;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  private static extern IntPtr GetProcessWindowStation();

  [DllImport("user32.dll")]
  private static extern IntPtr GetThreadDesktop(uint dwThreadId);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetUserObjectInformationW(
    IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr OpenDesktopW(
    string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool CloseDesktop(IntPtr hDesktop);

  [DllImport("user32.dll")]
  private static extern bool EnumDesktopWindows(
    IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  public static string GetCurrentDesktopPath() {
    var station = new StringBuilder(256);
    var desktop = new StringBuilder(256);
    uint needed;
    GetUserObjectInformationW(GetProcessWindowStation(), 2, station, 256, out needed);
    GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, desktop, 256, out needed);
    return station.ToString() + "\\" + desktop.ToString();
  }

  public static ClaudioWindowInfo[] FindWindowsOnDefaultDesktop(int[] pids) {
    var result = new List<ClaudioWindowInfo>();
    if (pids == null || pids.Length == 0) return result.ToArray();
    var pidSet = new HashSet<int>(pids);
    IntPtr hDesktop = OpenDesktopW("Default", 0, false, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE);
    if (hDesktop == IntPtr.Zero) {
      throw new InvalidOperationException("OpenDesktop('Default') failed with Win32 error " + Marshal.GetLastWin32Error());
    }
    try {
      EnumDesktopWindows(hDesktop, (hWnd, lParam) => {
        uint ownerPid;
        GetWindowThreadProcessId(hWnd, out ownerPid);
        if (pidSet.Contains((int)ownerPid)) {
          var cls = new StringBuilder(256);
          GetClassNameW(hWnd, cls, cls.Capacity);
          var title = new StringBuilder(256);
          GetWindowTextW(hWnd, title, title.Capacity);
          RECT rect;
          GetWindowRect(hWnd, out rect);
          result.Add(new ClaudioWindowInfo {
            Pid = (int)ownerPid,
            Hwnd = hWnd.ToInt64(),
            Visible = IsWindowVisible(hWnd),
            Iconic = IsIconic(hWnd),
            ClassName = cls.ToString(),
            Title = title.ToString(),
            Left = rect.Left,
            Top = rect.Top,
            Width = rect.Right - rect.Left,
            Height = rect.Bottom - rect.Top
          });
        }
        return true;
      }, IntPtr.Zero);
    } finally {
      CloseDesktop(hDesktop);
    }
    return result.ToArray();
  }

  public static ClaudioLaunchResult LaunchOnDefaultDesktop(
    string exePath, string arguments, string workingDir, string explicitBaseUrl) {
    // Build a clean child environment without mutating the caller's PowerShell session.
    var envMap = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry de in Environment.GetEnvironmentVariables()) {
      string key = Convert.ToString(de.Key);
      if (string.IsNullOrEmpty(key)) continue;
      if (string.Equals(key, "ELECTRON_RUN_AS_NODE", StringComparison.OrdinalIgnoreCase)) continue;
      if (string.Equals(key, "CLAUDIO_SERVER_URL", StringComparison.OrdinalIgnoreCase)) continue;
      envMap[key] = Convert.ToString(de.Value) ?? "";
    }
    if (!string.IsNullOrEmpty(explicitBaseUrl)) {
      envMap["CLAUDIO_SERVER_URL"] = explicitBaseUrl;
    }

    var envBlock = new StringBuilder();
    foreach (var kv in envMap) {
      envBlock.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
    }
    envBlock.Append('\0');

    IntPtr envPtr = Marshal.StringToHGlobalUni(envBlock.ToString());
    try {
      var si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.lpDesktop = "WinSta0\\Default";
      si.dwFlags = STARTF_USESHOWWINDOW;
      si.wShowWindow = SW_SHOWNORMAL;

      var cmdLine = new StringBuilder("\"" + exePath + "\" " + arguments);
      PROCESS_INFORMATION pi;
      bool ok = CreateProcessW(
        exePath,
        cmdLine,
        IntPtr.Zero,
        IntPtr.Zero,
        false,
        CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP,
        envPtr,
        workingDir,
        ref si,
        out pi);
      if (!ok) {
        throw new InvalidOperationException("CreateProcessW failed with Win32 error " + Marshal.GetLastWin32Error());
      }
      CloseHandle(pi.hThread);
      return new ClaudioLaunchResult {
        Pid = pi.dwProcessId,
        ProcessHandle = pi.hProcess
      };
    } finally {
      Marshal.FreeHGlobal(envPtr);
    }
  }

  public static bool HasProcessExited(IntPtr hProcess, out uint exitCode) {
    exitCode = 0;
    if (hProcess == IntPtr.Zero) return true;
    if (!GetExitCodeProcess(hProcess, out exitCode)) return true;
    return exitCode != STILL_ACTIVE;
  }

  public static void ReleaseHandle(IntPtr handle) {
    if (handle != IntPtr.Zero) {
      CloseHandle(handle);
    }
  }
}
'@
    Add-Type -TypeDefinition $win32Source -Language CSharp
  }

  function Get-ClaudioElectronMainProcesses {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" -ErrorAction SilentlyContinue
    if (-not $procs) { return @() }
    return @($procs | Where-Object {
      $_.CommandLine -and
      ($_.CommandLine -match 'desktop[/\\]main\.cjs') -and
      ($_.CommandLine -notmatch '--type=')
    })
  }

  function Select-VisibleMainWindow($windows) {
    if (-not $windows) { return $null }
    return $windows | Where-Object {
      $_.ClassName -eq 'Chrome_WidgetWin_1' -and
      $_.Visible -and
      (-not $_.Iconic) -and
      $_.Width -ge 200 -and
      $_.Height -ge 80
    } | Select-Object -First 1
  }

  # Clean stale Claudio Electron main processes trapped on non-Default hidden desktops
  # (they hold the single-instance lock while having zero windows on WinSta0\Default).
  $existingMains = @(Get-ClaudioElectronMainProcesses)
  if ($existingMains.Count -gt 0) {
    $existingPids = [int[]]@($existingMains | ForEach-Object { [int]$_.ProcessId })
    $defaultWindows = @([ClaudioDesktopWin32]::FindWindowsOnDefaultDesktop($existingPids))
    $pidsOnDefault = @{}
    foreach ($w in $defaultWindows) {
      if ($w.ClassName -eq 'Chrome_WidgetWin_1' -or $w.ClassName -eq 'Electron_NotifyIconHostWindow') {
        $pidsOnDefault[$w.Pid] = $true
      }
    }
    $now = Get-Date
    foreach ($proc in $existingMains) {
      $procId = [int]$proc.ProcessId
      if (-not $pidsOnDefault.ContainsKey($procId)) {
        $ageSeconds = 999
        if ($proc.CreationDate) {
          $ageSeconds = ($now - $proc.CreationDate).TotalSeconds
        }
        if ($ageSeconds -ge 2) {
          Write-Host "Cleaning windowless hidden-desktop Claudio Electron process PID=$procId"
          & taskkill /pid $procId /T /F 2>&1 | Out-Null
          $waitClean = (Get-Date).AddSeconds(3)
          while ((Get-Date) -lt $waitClean) {
            if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 100
          }
        }
      }
    }
  }

  # Only an explicit -BaseUrl should bypass the desktop supervisor's backend auto-start.
  $explicitUrlArg = $null
  if ($PSBoundParameters.ContainsKey('BaseUrl')) {
    $explicitUrlArg = $BaseUrl
  }

  $launch = [ClaudioDesktopWin32]::LaunchOnDefaultDesktop(
    $electronExe,
    ('"' + $desktopMain + '"'),
    $repoRoot,
    $explicitUrlArg
  )

  try {
    $deadline = (Get-Date).AddSeconds([Math]::Max(5, $TimeoutSeconds))
    $secondInstanceDeadline = $null
    $verifiedWindow = $null

    while ((Get-Date) -lt $deadline) {
      $activeMains = @(Get-ClaudioElectronMainProcesses)
      $candidatePids = New-Object System.Collections.Generic.List[int]
      $candidatePids.Add($launch.Pid)
      foreach ($p in $activeMains) {
        $pidVal = [int]$p.ProcessId
        if (-not $candidatePids.Contains($pidVal)) {
          $candidatePids.Add($pidVal)
        }
      }

      $winList = @([ClaudioDesktopWin32]::FindWindowsOnDefaultDesktop($candidatePids.ToArray()))
      $hit = Select-VisibleMainWindow $winList
      if ($hit) {
        # Re-check after a short settle interval so transient/crashing windows do not pass.
        Start-Sleep -Milliseconds 300
        $recheck = @([ClaudioDesktopWin32]::FindWindowsOnDefaultDesktop([int[]]@($hit.Pid)))
        $confirmed = Select-VisibleMainWindow $recheck
        if ($confirmed) {
          $verifiedWindow = $confirmed
          break
        }
      }

      [uint32]$exitCode = 0
      if ([ClaudioDesktopWin32]::HasProcessExited($launch.ProcessHandle, [ref]$exitCode)) {
        if ($exitCode -ne 0) {
          throw "Claudio desktop process PID=$($launch.Pid) exited with code $exitCode before showing a visible window on WinSta0\Default."
        }
        # Exit code 0 happens when handing off to an already-running single instance.
        if (-not $secondInstanceDeadline) {
          $secondInstanceDeadline = (Get-Date).AddSeconds(3)
        } elseif ((Get-Date) -ge $secondInstanceDeadline) {
          throw "Claudio desktop launcher PID=$($launch.Pid) exited with code 0 (single-instance handoff), but no visible Claudio window appeared on WinSta0\Default."
        }
      }

      Start-Sleep -Milliseconds 250
    }

    if (-not $verifiedWindow) {
      $callerDesk = [ClaudioDesktopWin32]::GetCurrentDesktopPath()
      $activePids = @(Get-ClaudioElectronMainProcesses | ForEach-Object { $_.ProcessId }) -join ','
      throw "Timed out waiting for a visible Claudio desktop window on WinSta0\Default (callerDesktop=$callerDesk, launchedPid=$($launch.Pid), activeClaudioPids=[$activePids])."
    }

    $hwndHex = ('0x{0:X}' -f $verifiedWindow.Hwnd)
    if ($PSBoundParameters.ContainsKey('BaseUrl')) {
      Write-Host "Claudio desktop opened: $BaseUrl"
    } else {
      Write-Host 'Claudio desktop opened (backend auto-start)'
    }
    Write-Host "Window verified on WinSta0\Default: PID=$($verifiedWindow.Pid) HWND=$hwndHex ($($verifiedWindow.Hwnd)) Visible=True Size=$($verifiedWindow.Width)x$($verifiedWindow.Height) Title=$($verifiedWindow.Title)"
    exit 0
  } finally {
    [ClaudioDesktopWin32]::ReleaseHandle($launch.ProcessHandle)
  }
}

$roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { $_ }
$chrome = $null
foreach ($root in $roots) {
  $candidate = Join-Path $root 'Google\Chrome\Application\chrome.exe'
  if (Test-Path $candidate) { $chrome = $candidate; break }
}

if (-not $chrome) {
  throw 'chrome.exe not found. Install Google Chrome first.'
}

New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$chromeArgs = @(
  '--autoplay-policy=no-user-gesture-required',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  "--user-data-dir=$ProfileDir",
  '--no-first-run',
  '--no-default-browser-check'
)
# App mode by default (no address bar). Use -Tab for a normal tab.
if ($Tab) { $chromeArgs += $BaseUrl } else { $chromeArgs += "--app=$BaseUrl" }

Start-Process -FilePath $chrome -ArgumentList $chromeArgs
Write-Host "Chrome opened: $BaseUrl"
Write-Host "profile: $ProfileDir"
