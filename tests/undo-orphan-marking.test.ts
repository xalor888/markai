/**
 * ── 撤销点滚出时，整理记录必须同步被标记 ──
 *
 * 背景（真实用户反馈）：每次更新后打开设置页，健康检查都报「1 条记录已经无法撤销」。
 * 原因是两条保留策略不对称——整理记录留 200 条，撤销点只留 10 步。
 * 第 11 次自动整理之后，更早的记录就失去了撤销能力；健康检查如实把它报成待修问题，
 * 用户点一次修复、下一批整理之后又冒出来，看起来永远治不好。
 *
 * 修复是在源头闭合这个不对称：撤销点被滚出的那一刻，把对应 runId 的整理记录
 * 标成不可撤销。这里用真实 recorder + 真实 storage mock 跑完整链路。
 */
import assert from 'node:assert/strict';

const store = new Map<string, unknown>();
(globalThis as Record<string, unknown>).chrome = {
  storage: {
    local: {
      get: async (keys: string | string[]) => {
        const want = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of want) if (store.has(k)) out[k] = structuredClone(store.get(k));
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v));
      },
      remove: async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
      },
      getBytesInUse: async () => 0,
    },
    onChanged: { addListener: () => {}, removeListener: () => {} },
  },
};

let passed = 0;
async function ok(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const LOG_KEY = 'markai.organize.log';
const UNDO_KEY = 'markai.undo';

/** 已有 N 个撤销点 + M 条整理记录（runId 一一对应） */
function seed(pointCount: number, logCount: number) {
  store.clear();
  // 存储语义是「新在前」：序号 0 最新，序号越大越旧。
  // 这样第 11 个点进来时，被挤掉的正是序号最大的那个。
  const points = Array.from({ length: pointCount }, (_, i) => ({
    id: `u${i}`,
    runId: `auto-organize:${i}`,
    createdAt: 10_000 - i,
    ops: [],
    containsDelete: false,
  }));
  const logs = Array.from({ length: logCount }, (_, i) => ({
    id: `l${i}`,
    at: 10_000 - i,
    title: `bookmark ${i}`,
    url: `https://example.com/${i}`,
    domain: 'example.com',
    action: 'moved',
    detail: '归入测试分类',
    runId: `auto-organize:${i}`,
  }));
  store.set(UNDO_KEY, { points });
  store.set(LOG_KEY, logs);
}

async function newPoint(runId: string) {
  const { beginUndoTransaction, recordOp, endUndoTransaction } = await import('../src/lib/undo/recorder');
  await beginUndoTransaction(runId);
  recordOp({ kind: 'move', id: 'bm1', title: 't', fromParentId: 'p1', fromIndex: 0 });
  await endUndoTransaction(runId);
}

console.log('undo orphan marking');

await ok('滚出的撤销点对应的整理记录被打上 unreversibleAt', async () => {
  const { MAX_UNDO_POINTS } = await import('../src/lib/undo/recorder');
  seed(MAX_UNDO_POINTS, MAX_UNDO_POINTS);

  await newPoint('auto-organize:new');
  await new Promise((r) => setTimeout(r, 100));

  const logs = (store.get(LOG_KEY) as Record<string, unknown>[]) ?? [];
  // 被挤掉的是最旧的那条（序号 = MAX_UNDO_POINTS - 1）
  const oldestRunId = `auto-organize:${MAX_UNDO_POINTS - 1}`;
  const rolled = logs.find((e) => e.runId === oldestRunId);
  assert.ok(rolled, `最旧的记录 ${oldestRunId} 还在`);
  assert.ok(
    typeof rolled!.unreversibleAt === 'number',
    '被滚出的撤销点没打标记：健康检查会再次把它报成待修问题',
  );

  const live = logs.find((e) => e.runId === 'auto-organize:0');
  assert.equal(live?.unreversibleAt, undefined, '仍保有撤销点的记录不该被标记');
});

await ok('已是 undoneAt 的记录不会被改写成不可撤销', async () => {
  const logs = (store.get(LOG_KEY) as Record<string, unknown>[]) ?? [];
  const undone = logs.find((e) => e.runId === 'auto-organize:0');
  assert.ok(undone);
  undone!.undoneAt = 5555;
  store.set(LOG_KEY, logs);

  const { markRunIdsUnreversible } = await import('../src/lib/ai/organize-log');
  await markRunIdsUnreversible(['auto-organize:0']);

  const after = (store.get(LOG_KEY) as Record<string, unknown>[]).find((e) => e.runId === 'auto-organize:0');
  assert.equal(after?.unreversibleAt, undefined, '用户真的撤销过的语义不能被改写');
  assert.equal(after?.undoneAt, 5555);
});

await ok('升级后补跑一次：存量孤立记录被清掉', async () => {
  seed(2, 6);
  const { markExistingOrphanLogsUnreversible } = await import('../src/lib/ai/organize-log');
  const marked = await markExistingOrphanLogsUnreversible();
  assert.equal(marked, 4, `应标 4 条，实际 ${marked}`);
  const logs = (store.get(LOG_KEY) as Record<string, unknown>[]).filter(
    (e) => typeof e.unreversibleAt === 'number',
  );
  assert.equal(logs.length, 4);
});

await ok('幂等：再跑一次标 0 条', async () => {
  const { markExistingOrphanLogsUnreversible } = await import('../src/lib/ai/organize-log');
  const marked = await markExistingOrphanLogsUnreversible();
  assert.equal(marked, 0);
});

console.log(`\n${passed} passed`);
