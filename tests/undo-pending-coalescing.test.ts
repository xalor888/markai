/**
 * ── 撤销进行中事务「批量节流合并落盘」的行为与安全边界测试 ──
 *
 * 背景：旧实现把 PENDING_MAX_LAG_OPS 设为 2，批量操作中每多 2 条操作就绕过 250ms 窗口，
 * structuredClone 整份 active.ops 并排入 storage.local.set —— 2,000 次移动实测产生
 * 1,001 次写入、累计发送 100 万条操作（约 74 MB JSON），收尾 drain 阻塞近 2 秒（O(n²) 写放大）。
 *
 * 改成每 50 条或 250ms 落一次后必须同时满足：
 *  1. 合并生效：突发写入次数与累计传输量下降一个数量级以上，收尾不丢正式撤销点；
 *  2. 安全性不降：进程在事务中途被杀，已落盘部分仍能被恢复为可撤销记录；
 *  3. 顺序不退：慢写入期间的新改动不会被更旧的快照覆盖，收尾后无迟到写入复活 pending。
 *
 * 运行：npx tsx tests/undo-pending-coalescing.test.ts
 */
import assert from 'node:assert/strict';

const PENDING_KEY = 'markai.undo.pending';
const store = new Map<string, unknown>();

let pendingSetCalls = 0;
let pendingOpsSent = 0;
let delayMs = 0;
const inflightPending = new Set<Promise<void>>();

(globalThis as Record<string, unknown>).chrome = {
  storage: {
    local: {
      async get(keys?: string | string[] | null) {
        const ks = keys == null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of ks) if (store.has(k)) out[k] = structuredClone(store.get(k));
        return out;
      },
      async set(obj: Record<string, unknown>) {
        const isPending = Object.prototype.hasOwnProperty.call(obj, PENDING_KEY);
        if (isPending) {
          pendingSetCalls++;
          const snap = obj[PENDING_KEY] as { ops?: unknown[] } | undefined;
          pendingOpsSent += snap?.ops?.length ?? 0;
        }
        const run = (async () => {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          // 结构化克隆后再入存储（与 chrome.storage 一致），入参后续被改也不影响已落盘值
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        })();
        if (isPending) {
          inflightPending.add(run);
          void run.finally(() => inflightPending.delete(run));
        }
        await run;
      },
      async remove(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
      },
    },
  },
  bookmarks: {
    async getChildren() {
      return [];
    },
  },
};

const rec = await import('../src/lib/undo/recorder');

function resetAll() {
  store.clear();
  pendingSetCalls = 0;
  pendingOpsSent = 0;
  delayMs = 0;
  rec.resetUndoTransactionForTest();
}

const moveOp = (i: number) => ({
  kind: 'move' as const,
  id: `bm-${i}`,
  title: `书签 ${i}`,
  fromParentId: '1',
  fromIndex: i,
});

let passed = 0;
async function ok(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}

console.log('\n批量节流合并落盘（undo pending coalescing）');

await ok('2,000 次突发记录不再产生 O(n²) 写入放大，收尾撤销点完整且 pending 清空', async () => {
  resetAll();
  await rec.beginUndoTransaction('coalesce-burst');
  for (let i = 0; i < 2000; i++) rec.recordOp(moveOp(i));
  const point = await rec.endUndoTransaction();
  assert.ok(point, '应生成正式撤销点');
  assert.equal(point.ops.length, 2000, '正式撤销点必须包含全部 2,000 条操作');
  assert.ok(pendingSetCalls < 100, `pending 写入次数过大（${pendingSetCalls} 次，疑似又退化成逐批排队）`);
  assert.ok(pendingOpsSent < 50_000, `累计序列化的操作数过大（${pendingOpsSent}，旧实现约 1,000,000）`);
  assert.equal(store.has(PENDING_KEY), false, '正常收尾后 pending 必须清除');
  assert.equal(inflightPending.size, 0, '收尾返回时不应有在途 pending 写入');
});

await ok('慢写入期间持续新操作：合并补写最新状态，不留下旧快照或迟到写入', async () => {
  resetAll();
  delayMs = 40; // 每次 pending 落盘花 40ms，期间会持续塞入新操作
  await rec.beginUndoTransaction('coalesce-slow');
  for (let i = 0; i < 60; i++) {
    rec.recordOp(moveOp(i));
    if (i % 10 === 9) await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 300)); // 等单飞轮与补写自然落定
  assert.equal(inflightPending.size, 0, '一段时间后不应还有 pending 写入在跑');
  const snap = store.get(PENDING_KEY) as { ops: unknown[] } | undefined;
  assert.equal(snap?.ops.length, 60, '合并落盘最终快照必须覆盖全部 60 条操作');
  await rec.endUndoTransaction();
  delayMs = 0;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.has(PENDING_KEY), false, '收尾并等待后不得有迟到写入把 pending 复活');
});

await ok('事务中途“进程被杀”后：已落盘的 pending 仍能恢复成中断撤销点', async () => {
  resetAll();
  await rec.beginUndoTransaction('crash-mid-burst');
  for (let i = 0; i < 30; i++) rec.recordOp(moveOp(i));
  // 等到至少一份非空快照落盘（节流窗口内）
  for (let i = 0; i < 100; i++) {
    const snap = store.get(PENDING_KEY) as { ops?: unknown[] } | undefined;
    if ((snap?.ops?.length ?? 0) > 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const saved = store.get(PENDING_KEY) as { ops: unknown[] } | undefined;
  assert.ok((saved?.ops.length ?? 0) > 0, '进程被杀前应有已落盘的增量快照');

  // 模拟 SW 被直接回收：不走 endUndoTransaction，只丢内存 active
  rec.dropActiveForTest();
  await new Promise((r) => setTimeout(r, 300)); // 让已在路上的写入落定
  const recovered = await rec.recoverInterruptedTransaction();
  assert.ok(recovered, '应能恢复出被中断的撤销点');
  assert.equal(recovered.interrupted, true, '恢复出来的点必须标记为 interrupted');
  assert.ok(recovered.ops.length > 0 && recovered.ops.length <= 30, `恢复条数合理（${recovered.ops.length}）`);
  assert.equal(store.has(PENDING_KEY), false, '恢复成功后 pending 已清理');
});

console.log(`\n✓ undo-pending-coalescing：${passed} 项全部通过`);
