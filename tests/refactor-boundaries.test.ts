/**
 * ── 重构边界与去重收敛的回归测试 ──
 *
 * 锁住三类重构成果，防止后续维护悄悄退化回去：
 *  1. 前端包不再混入后台工具执行器：
 *     - 元数据来自纯模块 src/lib/ai/tools/meta.ts（无 import、与门面同源）；
 *     - 设置页读外部接口配置走 src/lib/external/store.ts（不碰 executeTool）；
 *     - register.ts 只在 Service Worker 分支内动态 import('./runtime')；
 *  2. 共享工具函数单一来源：findNode / rootLabel / FNV-1a hash32 语义不变；
 *  3. 反证脚本 scripts/falsify.mjs 的每一条回滚锚点在目标文件中精确匹配一次，
 *     不再出现“源码重构后锚点静默 SKIP / 一次命中 35 处”的假反证腐坏。
 *
 * 运行：npx tsx tests/refactor-boundaries.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const { TOOL_META, MUTATING_TOOLS } = await import('../src/lib/ai/tools/meta');
const facade = await import('../src/lib/ai/tools');
const { IMPLEMENTED_TOOL_NAMES, TOOL_META: FACADE_META, MUTATING_TOOLS: FACADE_MUTATING } = facade;

const { readExternalConfig, writeExternalConfig, readAudit, appendAudit, clearAudit, enqueueExternalDeletions, AUDIT_LIMIT } =
  await import('../src/lib/external/store');
const { findNode, rootLabel } = await import('../src/lib/bookmarks/tree');
const { findNode: storeFindNode } = await import('../src/stores/bookmarkStore');
const { hash32 } = await import('../src/lib/search/semantic/local-embed');
const { bucketOf } = await import('../src/lib/search/semantic/index');

let passed = 0;
async function ok(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}

// 极简 chrome.storage.local 内存实现，供 store.ts 功能验证
const mem = new Map<string, unknown>();
(globalThis as Record<string, unknown>).chrome = {
  storage: {
    local: {
      async get(key: string) {
        return { [key]: mem.get(key) };
      },
      async set(obj: Record<string, unknown>) {
        for (const [k, v] of Object.entries(obj)) mem.set(k, v);
      },
      async remove(key: string) {
        mem.delete(key);
      },
    },
  },
};

console.log('\n[R1] 工具元数据与门面契约');

await ok('tools/meta 与门面导出的 TOOL_META / MUTATING_TOOLS 是同一对象', () => {
  assert.equal(FACADE_META, TOOL_META);
  assert.equal(FACADE_MUTATING, MUTATING_TOOLS);
});

await ok('TOOL_META 覆盖全部且只覆盖已实现的工具，中文标签非空', () => {
  assert.deepEqual(Object.keys(TOOL_META).sort(), [...IMPLEMENTED_TOOL_NAMES].sort());
  for (const n of IMPLEMENTED_TOOL_NAMES) assert.ok(TOOL_META[n]?.label.trim(), `${n} 缺中文标签`);
});

await ok('tools.ts 门面运行时导出集合与拆分前完全一致（11 项）', () => {
  assert.deepEqual(Object.keys(facade).sort(), [
    'IMPLEMENTED_TOOL_NAMES',
    'MUTATING_TOOLS',
    'TOOL_META',
    'assertFolder',
    'assertNoCycle',
    'classifyOneUrl',
    'copyNodeDeep',
    'ensureRoots',
    'executeTool',
    'getDeleteMode',
    'isRoot',
  ]);
});

console.log('\n[R2] 前端包边界（防止执行器/zod 再进预加载共享 chunk）');

await ok('tools/meta.ts 零 import，不依赖 zod 或任何执行器', () => {
  const code = stripComments(readSrc('src/lib/ai/tools/meta.ts'));
  assert.doesNotMatch(code, /\bimport\s/m);
  assert.doesNotMatch(code, /from\s+['"]zod['"]/);
});

await ok('UI 侧元数据消费方只从 tools/meta 引，不引门面 tools.ts', () => {
  for (const rel of [
    'src/components/chat/message-view.tsx',
    'src/stores/aiStore.ts',
    'src/lib/chat/retry-safety.ts',
  ]) {
    const code = stripComments(readSrc(rel));
    assert.doesNotMatch(code, /from\s+['"]@\/lib\/ai\/tools['"]/, `${rel} 仍从 tools.ts 门面引元数据`);
    assert.match(code, /from\s+['"]@\/lib\/ai\/tools\/meta['"]/, `${rel} 应从 tools/meta 引元数据`);
  }
});

await ok('外部接口存储 store.ts 不引用 executeTool / runtime', () => {
  const code = stripComments(readSrc('src/lib/external/store.ts'));
  assert.doesNotMatch(code, /executeTool|external\/runtime|from\s+['"]\.\/runtime['"]/);
});

await ok('设置页 external-settings 走 store.ts，register.ts 不静态引 runtime', () => {
  const settings = stripComments(readSrc('src/components/options/external-settings.tsx'));
  assert.doesNotMatch(settings, /from\s+['"]@\/lib\/external\/runtime['"]/);
  assert.match(settings, /from\s+['"]@\/lib\/external\/store['"]/);

  const reg = stripComments(readSrc('src/lib/external/register.ts'));
  assert.doesNotMatch(reg, /^\s*import\s+[^;]*from\s+['"]\.\/runtime['"]/m);
  assert.match(reg, /import\(['"]\.\/runtime['"]\)/);
});

console.log('\n[R3] 抽取后的 external/store.ts 功能不变');

await ok('配置读写往返与非法字段归一', async () => {
  mem.clear();
  assert.equal(await readExternalConfig(), null);
  await writeExternalConfig({ enabled: true, port: -3, token: 't', allowWrites: true } as never);
  const got = await readExternalConfig();
  assert.equal(got?.enabled, true);
  assert.equal(got?.port, 8787);
  assert.equal(got?.token, 't');
  assert.equal(got?.allowWrites, true);
});

await ok('审计日志最新在前、按 AUDIT_LIMIT 截断、可清空', async () => {
  mem.clear();
  for (let i = 0; i < AUDIT_LIMIT + 15; i++) {
    await appendAudit({ at: i, client: 'test', tool: 'stats', ok: true, summary: `s${i}` });
  }
  const list = await readAudit();
  assert.equal(list.length, AUDIT_LIMIT);
  assert.equal(list[0]?.summary, `s${AUDIT_LIMIT + 14}`);
  await clearAudit();
  assert.deepEqual(await readAudit(), []);
});

await ok('外部删除提议按 bookmarkId 去重，且已执行/已放弃的存量终态不被新提议复活', async () => {
  mem.clear();
  const { AI_STORAGE_KEY } = await import('../src/stores/aiStore');
  const mk = (id: string, status: 'pending' | 'executed' | 'declined') => ({
    id: 'p-' + id + '-' + status,
    bookmarkId: id,
    title: id,
    reason: 'test',
    status,
    createdAt: 1,
  });
  // a 已执行、b 已放弃、c 待确认
  const first = await enqueueExternalDeletions([mk('a', 'executed'), mk('b', 'declined'), mk('c', 'pending')] as never);
  assert.equal(first, 3);
  // 外部再次提议 a/b（pending）不应复活终态；c 同键重复不新增；d 是新项
  const second = await enqueueExternalDeletions([
    mk('a', 'pending'),
    mk('b', 'pending'),
    mk('c', 'pending'),
    mk('d', 'pending'),
  ] as never);
  assert.equal(second, 1, '只应新增 1 条（d），终态复活不计入新增');
  const stored = mem.get(AI_STORAGE_KEY) as { pendingDeletions: Array<{ bookmarkId: string; status: string }> };
  assert.equal(stored.pendingDeletions.length, 4, '总条数去重后应为 4');
  assert.equal(stored.pendingDeletions.find((p) => p.bookmarkId === 'a')?.status, 'executed');
  assert.equal(stored.pendingDeletions.find((p) => p.bookmarkId === 'b')?.status, 'declined');
  assert.equal(stored.pendingDeletions.find((p) => p.bookmarkId === 'd')?.status, 'pending');
});

console.log('\n[R4] 树与哈希工具单一来源');

await ok('bookmarkStore 的 findNode 与 lib/bookmarks/tree 同源且查找正确', () => {
  assert.equal(storeFindNode, findNode);
  const tree = [
    { id: '1', title: '书签栏', children: [{ id: '10', title: '技术', children: [{ id: '11', title: 'A', url: 'https://a' }] }] },
  ] as chrome.bookmarks.BookmarkTreeNode[];
  assert.equal(findNode(tree, '1')?.title, '书签栏');
  assert.equal(findNode(tree, '11')?.title, 'A');
  assert.equal(findNode(tree, 'missing'), null);
});

await ok('rootLabel 优先非空标题，空标题才按常见根 id 兜底', () => {
  const mk = (id: string, title: string) => ({ id, title }) as chrome.bookmarks.BookmarkTreeNode;
  assert.equal(rootLabel(mk('1', '我的书签栏')), '我的书签栏');
  assert.equal(rootLabel(mk('1', '')), '书签栏');
  assert.equal(rootLabel(mk('2', '  ')), '其他书签');
  assert.equal(rootLabel(mk('3', '')), '移动设备');
  assert.equal(rootLabel(mk('root-xyz', '')), '根目录');
});

await ok('hash32 符合 FNV-1a 32 位标准向量，bucketOf 与 hash32 一致', () => {
  assert.equal(hash32(''), 0x811c9dc5);
  assert.equal(hash32('a'), 0xe40c292c);
  assert.equal(hash32('foobar'), 0xbf9cf968);
  for (const id of ['1', 'abc', 'bookmark-999']) {
    assert.equal(bucketOf(id, 1), 0);
    assert.equal(bucketOf(id, 7), hash32(id) % 7);
    assert.equal(bucketOf(id, 16), hash32(id) % 16);
  }
});

console.log('\n[R5] 反证脚本锚点完整性守卫');

await ok('falsify.mjs 全部用例的 from 在目标文件唯一命中、to 不同且 expectFail 非空', () => {
  const code = readSrc('scripts/falsify.mjs');
  const start = code.indexOf('const cases =');
  assert.ok(start >= 0, '未找到 falsify cases 定义');
  const end = code.indexOf('\n];', start);
  assert.ok(end > start, '未找到 falsify cases 结尾');
  const arrayExpr = code.slice(start, end + 3).replace('const cases =', '(').replace(/;\s*$/, ')');
  const cases = vm.runInNewContext(arrayExpr) as Array<{ name: string; file: string; from: string; to: string; expectFail?: string[] }>;
  assert.ok(cases.length >= 175, `反证用例数异常（${cases.length}）`);
  const problems: string[] = [];
  for (const c of cases) {
    const path = join(ROOT, c.file);
    if (!existsSync(path)) {
      problems.push(`${c.name}: 文件不存在 ${c.file}`);
      continue;
    }
    const text = readFileSync(path, 'utf8');
    const count = text.split(c.from).length - 1;
    if (count !== 1) problems.push(`${c.name}: 锚点命中 ${count} 次（${c.file}）`);
    if (c.from === c.to) problems.push(`${c.name}: from 与 to 相同`);
    if (!Array.isArray(c.expectFail) || c.expectFail.length === 0) problems.push(`${c.name}: expectFail 为空`);
  }
  assert.deepEqual(problems, [], `falsify 锚点腐坏：\n${problems.join('\n')}`);
});

console.log('\n[R6] 防「屎山」结构护栏（防再次长成上帝文件、跨层耦合与重复轮子）');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

/** 从源码提取静态 import / export from 的模块说明符（忽略注释） */
function importSpecifiers(src: string): string[] {
  const code = stripComments(src);
  const specs: string[] = [];
  for (const m of code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) specs.push(m[1]!);
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g)) specs.push(m[1]!);
  return specs;
}

/** 把说明符解析为仓库内绝对文件路径（解析不到返回 null，如外部 npm 包） */
function resolveLocalImport(fromFile: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith('@/')) base = join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec);
  if (!base) return null;
  const clean = base.replace(/\.ts$/, '');
  for (const cand of [clean, clean + '.ts', clean + '.tsx', join(clean, 'index.ts'), join(clean, 'index.tsx')]) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

await ok('UI 组件目录（src/components）严禁引入任何后台工具执行器（只允许 tools/meta）', () => {
  const toolsDir = join(ROOT, 'src/lib/ai/tools');
  const facadeFile = join(ROOT, 'src/lib/ai/tools.ts');
  const metaFile = join(toolsDir, 'meta.ts');
  const offenders: string[] = [];
  for (const file of walkTsFiles(join(ROOT, 'src/components'))) {
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      const resolved = resolveLocalImport(file, spec);
      if (!resolved) continue;
      if ((resolved === facadeFile || (resolved.startsWith(toolsDir + '/') && resolved !== metaFile))) {
        offenders.push(`${file.slice(ROOT.length + 1)} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `UI 组件引入了后台执行器（会打进前端包）：\n${offenders.join('\n')}`);
});

await ok('工具执行器目录严禁反向依赖 UI 组件，且模块间依赖无环、跨领域调用受控', () => {
  const toolsDir = join(ROOT, 'src/lib/ai/tools');
  const entryFiles = [...walkTsFiles(toolsDir), join(ROOT, 'src/lib/ai/tools.ts')];
  const graph = new Map<string, string[]>();

  // 允许的内部跨模块依赖：各领域模块只可依赖 ./context；cleanup 额外可用 ./organize 的 classifyOneUrl
  const allowedInternalDeps: Record<string, Set<string>> = {
    'context.ts': new Set(),
    'meta.ts': new Set(),
    'read.ts': new Set(['context.ts']),
    'crud.ts': new Set(['context.ts']),
    'organize.ts': new Set(['context.ts']),
    'memory.ts': new Set(['context.ts']),
    'cleanup.ts': new Set(['context.ts', 'organize.ts']),
    'tools.ts': new Set(),
  };

  for (const file of entryFiles) {
    const base = file.split('/').pop()!;
    const deps: string[] = [];
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      const resolved = resolveLocalImport(file, spec);
      if (!resolved) continue;
      assert.ok(!resolved.includes('/src/components/'), `${base} 反向依赖了 UI 组件：${spec}`);
      if (resolved.startsWith(toolsDir + '/') || resolved === join(ROOT, 'src/lib/ai/tools.ts')) {
        deps.push(resolved);
        if (base !== 'tools.ts') {
          const targetName = resolved.slice(toolsDir.length + 1);
          assert.ok(
            allowedInternalDeps[base]?.has(targetName),
            `${base} 引入了非白名单的内部模块 ${targetName}（跨领域耦合）`,
          );
        }
      }
    }
    graph.set(file, deps);
  }

  // DFS 检测循环依赖
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dfs = (node: string, trail: string[]) => {
    if (visited.has(node)) return;
    assert.ok(!visiting.has(node), `工具层出现循环依赖：${[...trail, node].map((p) => p.split('/').slice(-2).join('/')).join(' -> ')}`);
    visiting.add(node);
    for (const next of graph.get(node) ?? []) dfs(next, [...trail, node]);
    visiting.delete(node);
    visited.add(node);
  };
  for (const f of graph.keys()) dfs(f, []);
});

await ok('findNode 与 FNV-1a 哈希不得在 src 下再长出第二份实现', () => {
  const findNodeHits: string[] = [];
  const fnvHits: string[] = [];
  for (const file of walkTsFiles(join(ROOT, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const rel = file.slice(ROOT.length + 1);
    if (/\bfunction\s+findNode\s*\(/.test(code)) findNodeHits.push(rel);
    if (code.includes('0x811c9dc5')) fnvHits.push(rel);
  }
  assert.deepEqual(findNodeHits, ['src/lib/bookmarks/tree.ts'], `findNode 重复定义：${findNodeHits.join(', ')}`);
  assert.deepEqual(fnvHits, ['src/lib/search/semantic/local-embed.ts'], `FNV-1a 哈希重复实现：${fnvHits.join(', ')}`);
});

await ok('拆分后的模块规模护栏：门面保持薄调度，单领域模块不再长成三千行巨兽', () => {
  const countLines = (rel: string) => readSrc(rel).split('\n').length;
  assert.ok(countLines('src/lib/ai/tools.ts') <= 350, 'tools.ts 应只做注册与调度，超限时请拆到领域模块');
  for (const name of ['context', 'read', 'crud', 'organize', 'cleanup', 'memory', 'meta']) {
    const lines = countLines(`src/lib/ai/tools/${name}.ts`);
    assert.ok(lines <= 1000, `tools/${name}.ts 已达 ${lines} 行，请按子领域继续拆分而不是继续堆叠`);
  }
  assert.ok(countLines('src/lib/external/store.ts') <= 200, 'external/store.ts 只放纯存储读写，超限时继续细分');
});

console.log(`\n✓ refactor-boundaries：${passed} 项全部通过`);
