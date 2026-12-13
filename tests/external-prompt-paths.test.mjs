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
 * 只读源码与配置，不依赖 `.output` —— CI 的 `npm test` 跑在 build 之前，
 * 依赖构建产物的测试会在这个阶段毫无意义地失败。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

console.log('external prompt path guards');

// 1. wxt.config.ts 不得把构建机的绝对路径注入产物
await ok('wxt config injects repository-relative paths only', () => {
  const config = readFileSync(join(ROOT, 'wxt.config.ts'), 'utf8');
  // 只看 __MARKAI_*_PATH__ 的实际赋值语句：注释里提到 process.cwd() 是在解释为什么不能用它。
  const assignments = config
    .split('\n')
    .filter((line) => /__MARKAI_(BRIDGE|CLI)_PATH__\s*:/.test(line) && !line.trim().startsWith('//'));
  assert.ok(assignments.length === 2, `找到了 ${assignments.length} 条 __MARKAI_*_PATH__ 赋值，应为 2 条`);
  for (const line of assignments) {
    assert.ok(
      !/process\.cwd\(\)/.test(line),
      `构建常量用了 process.cwd()：CI 会把 runner 绝对路径烙进发布包 —— ${line.trim()}`,
    );
  }
  assert.ok(
    config.includes("JSON.stringify('tools/markai-bridge.mjs')"),
    'wxt.config.ts 没有注入相对的桥路径',
  );
  assert.ok(
    config.includes("JSON.stringify('tools/markai.mjs')"),
    'wxt.config.ts 没有注入相对的 CLI 路径',
  );
});

// 2. 构建时必须把 tools/ 同步进 public/tools/（否则扩展包里没有桥脚本）
await ok('build syncs tools into the extension bundle', () => {
  const config = readFileSync(join(ROOT, 'wxt.config.ts'), 'utf8');
  assert.ok(
    /build:before/.test(config) && /syncBridgeScripts/.test(config),
    'wxt.config.ts 缺少 build:before 钩子：扩展包里不会有 tools/',
  );
  for (const name of ['markai-bridge.mjs', 'markai.mjs']) {
    assert.ok(config.includes(name), `build 钩子没有同步 ${name}`);
  }
});

// 3. Release 必须把 tools 作为附件发布
await ok('release workflow publishes the bridge scripts', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  for (const name of ['tools/markai-bridge.mjs', 'tools/markai.mjs']) {
    assert.ok(
      workflow.includes(name),
      `release.yml 没有发布 ${name}：Release 里只有 zip，提示词第一步会 ENOENT`,
    );
  }
});

// 4. 提示词在相对路径时必须给出定位说明
await ok('prompt explains where a relative bridge path lives', () => {
  const prompt = readFileSync(join(ROOT, 'src/lib/external/prompt.ts'), 'utf8');
  assert.ok(
    /bridgeIsAbsolute/.test(prompt),
    'prompt.ts 没有区分绝对/相对路径',
  );
  assert.ok(
    /MarkAI repo root/.test(prompt) && /仓库根/.test(prompt),
    'prompt.ts 没有给相对路径补充定位说明（中英双语各一处）',
  );
});


// 5. 桥与 CLI 必须能在「没有 package.json 的独立目录」里运行
//
// 这两个脚本既在仓库里跑，也会被用户从 Release 单独下载到任意目录。
// 之前它们硬读 `../package.json`，用户下载后第一行就 ENOENT。
await ok('bridge and cli run without a sibling package.json', async () => {
  const { mkdtemp, copyFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawn } = await import('node:child_process');

  const dir = await mkdtemp(join(tmpdir(), 'markai-standalone-'));
  try {
    await copyFile(join(ROOT, 'tools', 'markai-bridge.mjs'), join(dir, 'markai-bridge.mjs'));
    await copyFile(join(ROOT, 'tools', 'markai.mjs'), join(dir, 'markai.mjs'));

    // --print-mcp-config 是最轻的启动路径：读 package.json + 立刻退出，不占端口
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(dir, 'markai-bridge.mjs'), '--print-mcp-config'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out, err }));
    });

    assert.equal(result.code, 0, `独立目录里启动失败（exit ${result.code}）：${result.err}`);
    assert.ok(result.out.includes('markai-bridge.mjs'), '没打印出 MCP 配置');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed`);
