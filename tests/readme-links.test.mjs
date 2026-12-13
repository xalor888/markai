/**
 * ── README 链接守卫 ──
 *
 * 真实发生过的缺陷：`c56b8fa` 一次性删掉 136 份过程文档（含
 * `docs/changes-summary.md`、`docs/acceptance-checklist.md`），
 * 但 README 顶部的导航区仍指向它们 —— 用户点进去是 404。
 *
 * 这类问题没有测试就会反复出现：删文档的人不会想到去改 README。
 * 这里校验 README 里所有**仓库内相对链接**都真实存在；
 * 外链（http/https）、锚点（#...）和 mailto 不检查（离线跑不了网络校验）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');

console.log('readme links');

/** 抽出 markdown 里的 [text](target)，跳过图片语法 ![alt](src) */
const targets = [];
for (const m of README.matchAll(/(^|[^!])\[[^\]]*\]\(([^)\s]+)\)/g)) {
  targets.push(m[2]);
}

const isExternal = (t) =>
  /^(https?:|mailto:|tel:|data:)/i.test(t) || t.startsWith('#') || t.startsWith('//');

const relative = [...new Set(targets.filter((t) => !isExternal(t)))].sort();

let failed = 0;
for (const target of relative) {
  // 去掉 #锚点与 ?query，只校验路径部分
  const path = target.split('#')[0].split('?')[0];
  if (!path) continue;
  const abs = join(ROOT, decodeURIComponent(path));
  if (!existsSync(abs)) {
    console.error(`  ✗ 链接指向不存在的文件：${target}`);
    failed += 1;
  }
}

assert.equal(
  failed,
  0,
  `README 里有 ${failed} 个相对链接指向不存在的文件（删文档时忘了同步 README）`,
);

console.log(`  ✓ ${relative.length} 个仓库内相对链接全部存在`);
console.log('\n1 passed');
