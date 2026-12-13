/**
 * ── 对外接口提示词的路径回归测试 ──
 *
 * 两个曾真实发生的缺陷，必须在这里被挡住：
 *  1. 构建时把 `join(process.cwd(), 'tools', …)` 注入 vite define，
 *     发布包由 CI runner 构建 → 产物烙进 `/home/runner/work/…`，
 *     用户在「设置页 → 复制给 AI 的提示词」拿到的第一条命令就 ENOENT。
 *  2. Release 只上传 `.output/*.zip`，不含 `tools/*.mjs`，
 *     用户手里的扩展**没有任何可运行的桥脚本**。
 *
 * 用真读文件的方式验证：构建产物的 JS 里不得出现构建机的绝对路径；
 * 产物中所有 markai-bridge 引用都必须是相对路径。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUTPUT = join(ROOT, '.output', 'chrome-mv3');

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

console.log('external prompt path guards');

const buildExists = existsSync(OUTPUT);
if (!buildExists) {
  console.error(`没有构建产物：${OUTPUT}（先跑 npm run build）`);
  process.exit(1);
}

// 1. 产物里不得出现构建机的绝对路径（CI runner / 开发者 home）
ok('bundle has no build-machine absolute path', () => {
  const chunksDir = join(OUTPUT, 'chunks');
  const jsFiles = readdirSync(chunksDir).filter((f) => f.endsWith('.js'));
  const forbidden = [
    '/home/runner',
    '/Users/xalor',
    '/private/tmp',
    join(ROOT, 'tools'), // 开发者本机的仓库路径
  ];
  for (const file of jsFiles) {
    const text = readFileSync(join(chunksDir, file), 'utf8');
    for (const needle of forbidden) {
      assert.ok(
        !text.includes(needle),
        `${file} 里出现了构建机绝对路径 "${needle}"：发布出去的提示词会用这个路径启动桥`,
      );
    }
  }
});

// 2. 产物里引用的桥脚本必须是相对路径
ok('bridge reference is repository-relative', () => {
  const chunksDir = join(OUTPUT, 'chunks');
  const jsFiles = readdirSync(chunksDir).filter((f) => f.endsWith('.js'));
  let found = false;
  for (const file of jsFiles) {
    const text = readFileSync(join(chunksDir, file), 'utf8');
    for (const match of text.matchAll(/(\S{0,80}markai-bridge\.mjs)/g)) {
      found = true;
      const ref = match[1];
      assert.ok(
        !ref.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(ref),
        `${file} 里的桥路径是绝对路径：${ref}`,
      );
    }
  }
  assert.ok(found, '构建产物里没找到任何 markai-bridge.mjs 引用（提示词功能可能已失效）');
});

// 3. 桥脚本必须随扩展一起打包，否则用户拿到 zip 也无法启动
ok('tools are packaged inside the extension', () => {
  for (const name of ['markai-bridge.mjs', 'markai.mjs']) {
    assert.ok(
      existsSync(join(OUTPUT, 'tools', name)),
      `扩展产物缺少 tools/${name}：用户下载 zip 后没有可运行的桥脚本`,
    );
  }
});

// 4. Release 必须把 tools 作为附件发布
ok('release workflow publishes the bridge scripts', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  for (const name of ['tools/markai-bridge.mjs', 'tools/markai.mjs']) {
    assert.ok(
      workflow.includes(name),
      `release.yml 没有发布 ${name}：Release 里只有 zip，提示词第一步会 ENOENT`,
    );
  }
});

console.log(`\n${passed} passed`);
