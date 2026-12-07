import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lintRepo } from '../scripts/lint-repo.mjs';
import { stampSwCache } from '../scripts/stamp-sw-cache.mjs';

const ROOT_DIR = path.resolve('.');

/**
 * 从 Express app._router.stack 提取所有真实注册的 HTTP 路由（含方法和路径模式）。
 */
function extractExpressRoutes(app) {
  const routes = [];
  const stack = app?._router?.stack || [];
  for (const layer of stack) {
    if (layer.route && layer.route.path) {
      const methods = Object.keys(layer.route.methods || {})
        .filter(m => layer.route.methods[m])
        .map(m => m.toUpperCase());
      for (const method of methods) {
        routes.push({ method, path: String(layer.route.path) });
      }
    }
  }
  return routes;
}

/**
 * 从 README.md 中提取所有明确声明了 HTTP 动词的公开 `/api/...` 接口（如 `GET /api/status`、`PUT /api/continue-pool`）。
 */
function extractDocumentedApiEndpoints(readmeText) {
  const found = [];
  const re = /\b(GET|POST|PUT|DELETE)\s+(\/api\/[A-Za-z0-9_/:.-]+)/g;
  let m;
  while ((m = re.exec(readmeText)) !== null) {
    const method = m[1].toUpperCase();
    const rawPath = m[2].replace(/[.,;:)）]+$/, '');
    found.push({ method, path: rawPath });
  }
  const seen = new Set();
  return found.filter(item => {
    const key = `${item.method} ${item.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function createMinimalFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-guardrail-'));
  fs.mkdirSync(path.join(dir, 'pwa'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pwa/views'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'server/services'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'claudio-fixture',
    engines: { node: '>=22.12.0' },
    dependencies: { express: '^4.21.0' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(dir, '.github/workflows/ci.yml'), "node-version: '22'\n");
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# 更新日志\n\n## 未发布\n\n## v0.1.0 — 2026-11-23\n');
  fs.writeFileSync(path.join(dir, '.env.example'), 'OPENWEATHER_CITY=Shanghai\n');
  fs.writeFileSync(
    path.join(dir, 'server/services/weather.js'),
    "export const DEFAULT_WEATHER_CITY = 'Shanghai';\nexport const c = () => DEFAULT_WEATHER_CITY;\n",
  );
  fs.writeFileSync(
    path.join(dir, 'server/services/settings.js'),
    "export const KEYS = ['music_provider', 'openweather_city'];\n",
  );
  fs.writeFileSync(
    path.join(dir, 'pwa/theme-store.js'),
    "export const ALLOWED_THEMES = Object.freeze(['auto', 'light', 'dark', 'pixel']);\n",
  );
  fs.writeFileSync(
    path.join(dir, 'pwa/views/settings.js'),
    "const fields = { musicProvider: '#set-music-provider', weatherCity: '#set-weather-city' };\nexport const k = ['music_provider', 'openweather_city', fields];\n",
  );
  fs.writeFileSync(
    path.join(dir, 'pwa/index.html'),
    '<!doctype html><link rel="stylesheet" href="/styles.css"><input id="set-music-provider"><input id="set-weather-city" placeholder="Shanghai"><script type="module" src="/app.js"></script>',
  );
  fs.writeFileSync(path.join(dir, 'pwa/styles.css'), 'body { margin: 0; }\n');
  fs.writeFileSync(path.join(dir, 'pwa/app.js'), "import './views/settings.js';\n");
  fs.writeFileSync(
    path.join(dir, 'pwa/sw.js'),
    "const CACHE = 'claudio-shell-v1';\nconst SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/views/settings.js'];\n",
  );
  stampSwCache(dir);
  return dir;
}

describe('repository mechanical guardrails (replaces prose rules)', () => {
  it('当前仓库通过全部静态守卫检查', () => {
    const result = lintRepo({ rootDir: ROOT_DIR });
    expect(result).toEqual({ ok: true, errors: [] });
  });

  it('README.md 公开声明的全部 /api/* 接口与 Express createApp() 真实注册路由双向对齐', async () => {
    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    const documented = extractDocumentedApiEndpoints(readme);
    expect(documented.length).toBeGreaterThanOrEqual(18);

    const { createApp } = await import('../server/app.js');
    const { app, stopBackground } = createApp({ rootDir: ROOT_DIR });
    stopBackground();
    const mounted = extractExpressRoutes(app);
    const mountedSet = new Set(mounted.map(r => `${r.method} ${r.path}`));

    for (const docRoute of documented) {
      expect(
        mountedSet.has(`${docRoute.method} ${docRoute.path}`),
        `README.md 记载的公开接口未在 server/app.js 注册: ${docRoute.method} ${docRoute.path}`,
      ).toBe(true);
    }

    // 关键公开契约端点必须在 README.md 中持续有文档覆盖
    const docPaths = new Set(documented.map(r => `${r.method} ${r.path}`));
    for (const required of [
      'GET /api/health/integrations',
      'GET /api/music/search',
      'POST /api/queue/external',
      'PUT /api/continue-pool',
      'GET /api/continue-pool',
      'DELETE /api/continue-pool',
      'POST /api/control',
      'GET /api/status',
    ]) {
      expect(docPaths.has(required), `核心公开契约缺失于 README.md: ${required}`).toBe(true);
    }
  });

  it('守卫能够精确拦截本机路径泄露、非法锁文件、漏升 SW 缓存、无 UI 配置项、新增主题与内置大脑复活', () => {
    const dir = createMinimalFixtureRepo();
    try {
      expect(lintRepo({ rootDir: dir })).toEqual({ ok: true, errors: [] });

      // 1. 本机绝对路径泄露
      fs.writeFileSync(path.join(dir, 'README.md'), 'Run "C:\\Users\\alice\\Claudio\\scripts\\open-player.ps1"\n');
      let res = lintRepo({ rootDir: dir });
      expect(res.ok).toBe(false);
      expect(res.errors.some(e => e.includes('windows-local-path'))).toBe(true);
      fs.unlinkSync(path.join(dir, 'README.md'));

      // 2. pnpm 锁文件与 devlog.md 脏文件
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs/devlog.md'), '# log\n');
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('pnpm-lock.yaml'))).toBe(true);
      expect(res.errors.some(e => e.includes('docs/devlog.md'))).toBe(true);
      fs.unlinkSync(path.join(dir, 'pnpm-lock.yaml'));
      fs.unlinkSync(path.join(dir, 'docs/devlog.md'));

      // 3. 修改 PWA 资源未跑 sw:stamp
      fs.writeFileSync(path.join(dir, 'pwa/styles.css'), 'body { margin: 4px; }\n');
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('[pwa-sw-cache]') && e.includes('npm run sw:stamp'))).toBe(true);
      const stamped = stampSwCache(dir);
      expect(stamped.bumped).toBe(true);
      expect(stamped.cacheName).toBe('claudio-shell-v2');
      expect(lintRepo({ rootDir: dir }).ok).toBe(true);

      // 4. 新增设置项未给界面入口
      fs.writeFileSync(
        path.join(dir, 'server/services/settings.js'),
        "export const KEYS = ['music_provider', 'openweather_city', 'secret_env_only_flag'];\n",
      );
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('secret_env_only_flag'))).toBe(true);
      fs.writeFileSync(
        path.join(dir, 'server/services/settings.js'),
        "export const KEYS = ['music_provider', 'openweather_city'];\n",
      );

      // 5. 擅自新增第 5 套主题
      fs.writeFileSync(
        path.join(dir, 'pwa/theme-store.js'),
        "export const ALLOWED_THEMES = Object.freeze(['auto', 'light', 'dark', 'pixel', 'cyberpunk']);\n",
      );
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('[theme-freeze]'))).toBe(true);
      fs.writeFileSync(
        path.join(dir, 'pwa/theme-store.js'),
        "export const ALLOWED_THEMES = Object.freeze(['auto', 'light', 'dark', 'pixel']);\n",
      );

      // 6. 复活内置大脑模块
      fs.writeFileSync(path.join(dir, 'server/claude.js'), 'export default {};\n');
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('[external-only-brain]'))).toBe(true);
      fs.unlinkSync(path.join(dir, 'server/claude.js'));

      // 7. 测试文件直接写 process.env 未清理（复现失误沉淀）
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tests/leak.test.js'), "process.env.LEAKED_TEST_VAR = '1';\n");
      res = lintRepo({ rootDir: dir });
      expect(res.errors.some(e => e.includes('[test-env-hygiene]') && e.includes('LEAKED_TEST_VAR'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('边界工具对非字符串 provider 与非对象曲目输入具备防御性（复现失误沉淀）', async () => {
    const { normalizeProviderName } = await import('../server/services/providers/base.js');
    const { mojibakeField } = await import('../server/utf8-guard.js');

    expect(normalizeProviderName([], { allowMulti: true })).toBe('');
    expect(normalizeProviderName({}, { allowMulti: true })).toBe('');
    expect(normalizeProviderName(123, { allowMulti: true })).toBe('');
    expect(normalizeProviderName('wy', { allowMulti: true })).toBe('netease');

    expect(mojibakeField(null)).toBeNull();
    expect(mojibakeField('raw-string')).toBeNull();
    expect(mojibakeField(['arr'])).toBeNull();
    expect(mojibakeField({ title: '晴\uFFFD天' })).toBe('title');
  });
});
