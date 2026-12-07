// @ts-check
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { computeSwShellDigest, parseSwShellEntries } from './stamp-sw-cache.mjs';

const FORBIDDEN_LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const FORBIDDEN_DISK_FILES = ['CONTEXT.md', 'docs/devlog.md'];
const FORBIDDEN_TRACKED_FILES = ['.mcp.json', 'state.db'];
const FORBIDDEN_INTERNAL_BRAIN_PATHS = ['server/claude.js', 'server/scheduler.js', 'server/dj'];
const FORBIDDEN_PACKAGES = ['@anthropic-ai/sdk', 'openai'];
const EXPECTED_THEMES = ['auto', 'light', 'dark', 'pixel'];

const TEXT_SCAN_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.json', '.md', '.yml', '.yaml',
  '.html', '.css', '.sh', '.ps1', '.py', '.txt', '.example',
]);

// 扫描本机绝对路径与明文凭据（排除 <user> / <workspace> 占位符）
const PERSONAL_TRACE_PATTERNS = [
  {
    name: 'windows-local-path',
    re: /\b[A-Za-z]:\\(?:Users|works|[A-Za-z0-9_ -]+\\works)\\[^\s"'`<>]+/gi,
  },
  {
    name: 'macos-user-path',
    re: /\/Users\/(?!<user>|yourname|example|me|alice|bob|test|runner)[A-Za-z0-9._-]+\/[^\s"'`<>]+/g,
  },
  {
    name: 'private-key-block',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    name: 'netease-music-u-cookie',
    re: /\bMUSIC_U=[A-Za-z0-9]{32,}/g,
  },
];

/**
 * 列出仓库内受检文件：优先 git ls-files（含未暂存的新跟踪候选），非 git 临时目录回退为递归遍历。
 * @param {string} rootDir
 * @returns {string[]}
 */
function listRepoFiles(rootDir) {
  if (fs.existsSync(path.join(rootDir, '.git'))) {
    try {
      const out = execFileSync(
        'git',
        ['-C', rootDir, 'ls-files', '--cached', '--others', '--exclude-standard'],
        { encoding: 'utf8' },
      );
      return [...new Set(out.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    } catch {
      // fall through to filesystem walk
    }
  }
  /** @type {string[]} */
  const results = [];
  /** @param {string} dir */
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) results.push(rel);
    }
  }
  walk(rootDir);
  return results;
}

/**
 * 从 pwa/index.html 出发静态追踪全部可达的壳层 JS / CSS / manifest 资源，确保离线壳不漏文件。
 * @param {string} pwaDir
 * @returns {string[]}
 */
export function collectReachablePwaShell(pwaDir) {
  const reachable = new Set(['/', '/index.html']);
  const indexHtmlPath = path.join(pwaDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) return [...reachable];

  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const assetRe = /\b(?:href|src)="([^"#?]+)"/g;
  /** @type {string[]} */
  const jsQueue = [];
  let m;
  while ((m = assetRe.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith('http:') || raw.startsWith('https:') || raw.startsWith('data:')) continue;
    const webPath = raw.startsWith('/') ? raw : `/${raw.replace(/^\.\//, '')}`;
    reachable.add(webPath);
    if (webPath.endsWith('.js')) jsQueue.push(webPath);
  }

  const visitedJs = new Set();
  while (jsQueue.length > 0) {
    const current = /** @type {string} */ (jsQueue.shift());
    if (visitedJs.has(current)) continue;
    visitedJs.add(current);
    const absJs = path.join(pwaDir, current.replace(/^\/+/, ''));
    if (!fs.existsSync(absJs)) continue;
    const rawCode = fs.readFileSync(absJs, 'utf8');
    const code = rawCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const importRe = /\bfrom\s+['"](\.[^'"]+\.js)['"]|\bimport\s*\(\s*['"](\.[^'"]+\.js)['"]\s*\)/g;
    let im;
    while ((im = importRe.exec(code)) !== null) {
      const spec = im[1] || im[2];
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
      const webPath = resolved.startsWith('/') ? resolved : `/${resolved}`;
      reachable.add(webPath);
      jsQueue.push(webPath);
    }
  }

  return [...reachable];
}

/**
 * 执行仓库静态守卫检查（替代原散文规则）。
 * @param {{ rootDir?: string }} [opts]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function lintRepo({ rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') } = {}) {
  /** @type {string[]} */
  const errors = [];
  const files = listRepoFiles(rootDir);

  // 1. 单一包管理器锁文件检查（替代 CLAUDE.md / CONTRIBUTING.md 散文）
  if (!fs.existsSync(path.join(rootDir, 'package-lock.json'))) {
    errors.push('[single-package-manager] Missing package-lock.json (npm is required).');
  }
  for (const badLock of FORBIDDEN_LOCKFILES) {
    if (fs.existsSync(path.join(rootDir, badLock)) || files.includes(badLock)) {
      errors.push(`[single-package-manager] Forbidden lockfile present: ${badLock}. Use npm only.`);
    }
  }

  // 2. 禁止入库的本地状态、敏感配置与死文档检查（.gitignore 已忽略的本地运行时 state.db/.mcp.json 仅拦截入库，不误伤本地 dev）
  for (const badRel of FORBIDDEN_DISK_FILES) {
    if (fs.existsSync(path.join(rootDir, badRel)) || files.includes(badRel)) {
      errors.push(`[no-forbidden-files] Forbidden file present: ${badRel}`);
    }
  }
  for (const badTracked of FORBIDDEN_TRACKED_FILES) {
    if (files.includes(badTracked)) {
      errors.push(`[no-forbidden-files] Forbidden runtime/secret file tracked in repo: ${badTracked}`);
    }
  }
  for (const rel of files) {
    const base = path.posix.basename(rel);
    if ((base === '.env' || (base.startsWith('.env.') && base !== '.env.example'))
      || /\.local\.[^/]+$/i.test(base)
      || /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(base)) {
      errors.push(`[no-forbidden-files] Sensitive or runtime file tracked in repo: ${rel}`);
    }
  }

  // 3. 禁止复活内置大脑与大模型 SDK 依赖（替代 CLAUDE.md / ADR-0001 散文）
  for (const legacyPath of FORBIDDEN_INTERNAL_BRAIN_PATHS) {
    if (fs.existsSync(path.join(rootDir, legacyPath))) {
      errors.push(`[external-only-brain] Removed internal-brain module resurfaced: ${legacyPath}`);
    }
  }
  const pkgPath = path.join(rootDir, 'package.json');
  /** @type {any} */
  let pkg = null;
  if (fs.existsSync(pkgPath)) {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const badPkg of FORBIDDEN_PACKAGES) {
      if (Object.prototype.hasOwnProperty.call(allDeps, badPkg)) {
        errors.push(`[external-only-brain] Forbidden LLM SDK dependency "${badPkg}" in package.json; Claudio runs in external-agent mode only.`);
      }
    }
  }

  // 4. 全仓文本隐私路径、密钥痕迹与 JS 语法检查
  for (const rel of files) {
    if (rel === 'scripts/lint-repo.mjs' || rel === 'tests/repo-guardrails.test.js') continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const ext = path.extname(rel).toLowerCase();
    const isEnvExample = path.posix.basename(rel) === '.env.example';

    if (TEXT_SCAN_EXTS.has(ext) || isEnvExample) {
      const content = fs.readFileSync(abs, 'utf8');
      for (const { name, re } of PERSONAL_TRACE_PATTERNS) {
        re.lastIndex = 0;
        const hit = re.exec(content);
        if (hit) {
          errors.push(`[no-personal-traces] ${rel} matched ${name}: "${hit[0]}"`);
        }
      }
    }

    if (ext === '.cjs') {
      try {
        // CommonJS 语法编译检查（不执行代码）
        new vm.Script(fs.readFileSync(abs, 'utf8'), { filename: rel });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`[syntax-check] ${rel}: ${msg}`);
      }
    } else if (ext === '.js' || ext === '.mjs') {
      if (typeof vm.SourceTextModule === 'function') {
        try {
          new vm.SourceTextModule(fs.readFileSync(abs, 'utf8'), { identifier: rel });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`[syntax-check] ${rel}: ${msg}`);
        }
      }
    }
  }

  // 5. 默认城市无个人痕迹且与 .env.example 一致（替代 CLAUDE.md「无个人痕迹」散文）
  const weatherPath = path.join(rootDir, 'server/services/weather.js');
  const envExamplePath = path.join(rootDir, '.env.example');
  const indexHtmlPath = path.join(rootDir, 'pwa/index.html');
  if (fs.existsSync(weatherPath) && fs.existsSync(envExamplePath)) {
    const weatherSrc = fs.readFileSync(weatherPath, 'utf8');
    const envSrc = fs.readFileSync(envExamplePath, 'utf8');
    const envCityMatch = envSrc.match(/^OPENWEATHER_CITY=(\S+)/m);
    const codeCityMatch = weatherSrc.match(/DEFAULT_WEATHER_CITY\s*=\s*'([^']+)'/);
    const fallbackChangsha = /getSetting\('openweather_city'\)\s*\|\|\s*'Changsha'/.test(weatherSrc);
    if (fallbackChangsha || !codeCityMatch) {
      errors.push('[no-personal-traces] server/services/weather.js must export DEFAULT_WEATHER_CITY matching .env.example (not personal city Changsha).');
    } else if (envCityMatch && codeCityMatch[1] !== envCityMatch[1]) {
      errors.push(`[no-personal-traces] Default city mismatch: weather.js="${codeCityMatch[1]}" vs .env.example="${envCityMatch[1]}"`);
    }
    if (fs.existsSync(indexHtmlPath) && envCityMatch) {
      const htmlSrc = fs.readFileSync(indexHtmlPath, 'utf8');
      if (htmlSrc.includes('id="set-weather-city"') && !htmlSrc.includes(`placeholder="${envCityMatch[1]}"`)) {
        errors.push(`[no-personal-traces] pwa/index.html #set-weather-city placeholder must match "${envCityMatch[1]}".`);
      }
    }
  }

  // 6. 主题冻结检查（替代 CLAUDE.md「不加主题」散文）
  const themeStorePath = path.join(rootDir, 'pwa/theme-store.js');
  if (fs.existsSync(themeStorePath)) {
    const themeSrc = fs.readFileSync(themeStorePath, 'utf8');
    const m = themeSrc.match(/ALLOWED_THEMES\s*=\s*Object\.freeze\(\[([^\]]+)\]\)/);
    if (!m) {
      errors.push('[theme-freeze] pwa/theme-store.js must export ALLOWED_THEMES = Object.freeze([...]).');
    } else {
      const actual = [...m[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map(x => x[1] || x[2]);
      if (JSON.stringify(actual) !== JSON.stringify(EXPECTED_THEMES)) {
        errors.push(`[theme-freeze] Theme list changed from ${JSON.stringify(EXPECTED_THEMES)} to ${JSON.stringify(actual)}.`);
      }
    }
  }

  // 7. 设置项必须有界面入口检查（替代 CLAUDE.md「少开终端」散文）
  const settingsServerPath = path.join(rootDir, 'server/services/settings.js');
  const settingsViewPath = path.join(rootDir, 'pwa/views/settings.js');
  if (fs.existsSync(settingsServerPath) && fs.existsSync(settingsViewPath) && fs.existsSync(indexHtmlPath)) {
    const serverSrc = fs.readFileSync(settingsServerPath, 'utf8');
    const viewSrc = fs.readFileSync(settingsViewPath, 'utf8');
    const htmlSrc = fs.readFileSync(indexHtmlPath, 'utf8');
    const keysMatch = serverSrc.match(/export\s+const\s+KEYS\s*=\s*\[([\s\S]*?)\];/);
    if (keysMatch) {
      const keys = [...keysMatch[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map(x => x[1] || x[2]);
      for (const key of keys) {
        if (!viewSrc.includes(key)) {
          errors.push(`[settings-ui-parity] Setting "${key}" in server/services/settings.js has no UI binding in pwa/views/settings.js.`);
        }
      }
    }
    const fieldsMatch = viewSrc.match(/const\s+fields\s*=\s*\{([\s\S]*?)\};/);
    if (fieldsMatch) {
      const ids = [...fieldsMatch[1].matchAll(/#([A-Za-z0-9_-]+)/g)].map(x => x[1]);
      for (const id of ids) {
        if (!htmlSrc.includes(`id="${id}"`)) {
          errors.push(`[settings-ui-parity] Selector "#${id}" in pwa/views/settings.js missing from pwa/index.html.`);
        }
      }
    }
  }

  // 8. PWA Service Worker 壳层完整性与 SHA-256 摘要校验（替代 CLAUDE.md / CONTRIBUTING.md / README.md 升版散文）
  const pwaDir = path.join(rootDir, 'pwa');
  const swPath = path.join(pwaDir, 'sw.js');
  if (fs.existsSync(swPath)) {
    const swSrc = fs.readFileSync(swPath, 'utf8');
    try {
      const shellEntries = parseSwShellEntries(swSrc);
      const { digest, missing } = computeSwShellDigest(pwaDir, shellEntries);
      if (missing.length > 0) {
        errors.push(`[pwa-sw-cache] pwa/sw.js SHELL lists non-existent files: ${missing.join(', ')}`);
      }
      const reachable = collectReachablePwaShell(pwaDir);
      const shellSet = new Set(shellEntries);
      for (const reqPath of reachable) {
        if (!shellSet.has(reqPath)) {
          errors.push(`[pwa-sw-cache] Reachable PWA asset "${reqPath}" missing from pwa/sw.js SHELL.`);
        }
      }
      const digestMatch = swSrc.match(/const\s+SHELL_DIGEST\s*=\s*'([0-9a-f]+)'/);
      if (!digestMatch) {
        errors.push('[pwa-sw-cache] pwa/sw.js missing SHELL_DIGEST. Run "npm run sw:stamp".');
      } else if (digestMatch[1] !== digest) {
        errors.push(`[pwa-sw-cache] PWA shell assets modified without updating pwa/sw.js (expected digest ${digest}, found ${digestMatch[1]}). Run "npm run sw:stamp".`);
      }
    } catch (err) {
      errors.push(`[pwa-sw-cache] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 9. Node 版本与 CI 一致性 + CHANGELOG.md 结构检查
  const ciPath = path.join(rootDir, '.github/workflows/ci.yml');
  if (pkg && fs.existsSync(ciPath)) {
    const engineMajorMatch = String(pkg.engines?.node || '').match(/(\d+)/);
    const ciSrc = fs.readFileSync(ciPath, 'utf8');
    const ciNodeMatch = ciSrc.match(/node-version:\s*['"]?(\d+)/);
    if (engineMajorMatch && ciNodeMatch && engineMajorMatch[1] !== ciNodeMatch[1]) {
      errors.push(`[ci-engine-sync] package.json engines.node (${pkg.engines.node}) major differs from ci.yml node-version (${ciNodeMatch[1]}).`);
    }
  }
  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath)) {
    const clSrc = fs.readFileSync(changelogPath, 'utf8');
    if (!/^##\s+未发布(?:\s|$)/m.test(clSrc) || !/^##\s+v\d+\.\d+\.\d+\s+—\s+\d{4}-\d{2}-\d{2}(?:\s|$)/m.test(clSrc)) {
      errors.push('[changelog-format] CHANGELOG.md must retain "## 未发布" and "## vX.Y.Z — YYYY-MM-DD" sections.');
    }
  }

  // 10. 测试文件环境变量污染守卫（源自 9 副本盲测中 5/9 复现的 process.env 泄露缺陷）
  for (const rel of files) {
    if (!rel.startsWith('tests/') || !rel.endsWith('.test.js') || rel === 'tests/repo-guardrails.test.js') continue;
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const testSrc = fs.readFileSync(abs, 'utf8');
    const assignedKeys = new Set([...testSrc.matchAll(/\bprocess\.env\.([A-Z0-9_]+)\s*=/g)].map(m => m[1]));
    for (const envKey of assignedKeys) {
      const hasCleanup = testSrc.includes(`delete process.env.${envKey}`)
        || testSrc.includes('unstubAllEnvs')
        || /delete\s+process\.env\[/.test(testSrc)
        || /process\.env\s*=\s*\{?\s*\.\.\./.test(testSrc)
        || /\b(?:orig|prev|saved|old)[A-Za-z0-9_]*\b/.test(testSrc);
      if (!hasCleanup) {
        errors.push(`[test-env-hygiene] ${rel} mutates process.env.${envKey} without teardown cleanup (use vi.stubEnv + vi.unstubAllEnvs or delete process.env.${envKey} in afterEach/finally).`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { ok, errors } = lintRepo();
  if (!ok) {
    console.error('❌ Repository lint failed:');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log('✓ Repository guardrails passed.');
}
