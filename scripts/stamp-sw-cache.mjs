// @ts-check
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEXT_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);

/**
 * 解析 pwa/sw.js 中的 SHELL 数组条目。
 * @param {string} swSource
 * @returns {string[]}
 */
export function parseSwShellEntries(swSource) {
  const match = swSource.match(/const\s+SHELL\s*=\s*\[([\s\S]*?)\];/);
  if (!match) throw new Error('pwa/sw.js missing const SHELL = [...]');
  const entries = [];
  const itemRe = /'([^']+)'|"([^"]+)"/g;
  let m;
  while ((m = itemRe.exec(match[1])) !== null) {
    entries.push(m[1] || m[2]);
  }
  return entries;
}

/**
 * 计算 SHELL 列表对应磁盘文件的跨平台确定性摘要（文本文件统一按 LF 归一化，消除 Windows/Linux 换行差异）。
 * @param {string} pwaDir
 * @param {string[]} shellEntries
 * @returns {{ digest: string, missing: string[] }}
 */
export function computeSwShellDigest(pwaDir, shellEntries) {
  const hash = createHash('sha256');
  /** @type {string[]} */
  const missing = [];
  const sorted = [...new Set(shellEntries)].sort();

  for (const entry of sorted) {
    const rel = entry === '/' ? 'index.html' : entry.replace(/^\/+/, '');
    const full = path.join(pwaDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      missing.push(entry);
      continue;
    }
    const ext = path.extname(full).toLowerCase();
    hash.update(`entry:${entry}\n`);
    if (TEXT_EXTS.has(ext)) {
      const normalized = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      hash.update(normalized, 'utf8');
    } else {
      hash.update(fs.readFileSync(full));
    }
    hash.update('\n---\n');
  }

  return {
    digest: hash.digest('hex').slice(0, 16),
    missing,
  };
}

/**
 * 将最新 SHELL_DIGEST 写入 pwa/sw.js；当摘要发生变化时自动递增 claudio-shell-vN。
 * @param {string} rootDir
 * @returns {{ cacheName: string, digest: string, bumped: boolean }}
 */
export function stampSwCache(rootDir) {
  const pwaDir = path.join(rootDir, 'pwa');
  const swPath = path.join(pwaDir, 'sw.js');
  const swSource = fs.readFileSync(swPath, 'utf8');
  const entries = parseSwShellEntries(swSource);
  const { digest, missing } = computeSwShellDigest(pwaDir, entries);
  if (missing.length > 0) {
    throw new Error(`pwa/sw.js SHELL references missing files: ${missing.join(', ')}`);
  }

  const prevDigestMatch = swSource.match(/const\s+SHELL_DIGEST\s*=\s*'([0-9a-f]+)'/);
  const prevDigest = prevDigestMatch ? prevDigestMatch[1] : '';
  const cacheMatch = swSource.match(/const\s+CACHE\s*=\s*'claudio-shell-v(\d+)';/);
  if (!cacheMatch) {
    throw new Error('pwa/sw.js missing const CACHE = \'claudio-shell-vN\';');
  }
  const currentVersion = Number(cacheMatch[1]);
  const shouldBump = prevDigest !== '' && prevDigest !== digest;
  const nextVersion = shouldBump ? currentVersion + 1 : currentVersion;
  const cacheName = `claudio-shell-v${nextVersion}`;

  let nextSource = swSource.replace(
    /const\s+CACHE\s*=\s*'claudio-shell-v\d+';/,
    `const CACHE = '${cacheName}';`,
  );

  if (prevDigestMatch) {
    nextSource = nextSource.replace(
      /const\s+SHELL_DIGEST\s*=\s*'[0-9a-f]+';/,
      `const SHELL_DIGEST = '${digest}';`,
    );
  } else {
    nextSource = nextSource.replace(
      `const CACHE = '${cacheName}';`,
      `const CACHE = '${cacheName}';\nconst SHELL_DIGEST = '${digest}';`,
    );
  }

  fs.writeFileSync(swPath, nextSource, 'utf8');
  return { cacheName, digest, bumped: nextVersion !== currentVersion };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const res = stampSwCache(rootDir);
  console.log(`[sw:stamp] ${res.cacheName} digest=${res.digest} bumped=${res.bumped}`);
}
