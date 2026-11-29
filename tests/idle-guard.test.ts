/**
 * ── 活动式空闲计时器（createIdleGuard）的契约测试 ──
 *
 * 这个守卫存在的唯一理由，是「操作结束后不能再被续命」：
 *  · 正常活动 → 每次 bump 重新计时；
 *  · 卡住 → 到点触发一次，且只触发一次；
 *  · dispose 之后 → 定时器清掉，**迟到的 bump 不得重新装表**。
 *
 * 最后一条是真实故障的根因：工具已经 await 返回、finally 已 clearTimeout，
 * 并发池里剩下的 worker 才走到进度回调，把 3 分钟定时器重新装上，
 * 进程被吊住 170 秒（`npm test` 从 42 秒变成 215 秒）。
 *
 * 运行：npx tsx tests/idle-guard.test.ts
 */
import assert from 'node:assert/strict';
import { createIdleGuard } from '../src/lib/ai/idle-guard';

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

/** 记录 60ms 以上的活定时器，用来断言"没有留下长定时器" */
function trackLongTimers() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    const id = realSet(() => {
      live.delete(id);
      (fn as (...a: unknown[]) => void)(...rest);
    }, ms as number);
    if ((ms ?? 0) >= 60) live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    live.delete(id);
    return realClear(id);
  }) as typeof clearTimeout;
  return {
    live,
    restore() {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

console.log('[空闲守卫]');

await ok('没有活动时到点触发一次超时', async () => {
  let fired = 0;
  const g = createIdleGuard(40, () => fired++);
  await sleep(80);
  assert.equal(fired, 1, '应触发一次');
  assert.equal(g.fired, true);
  g.dispose();
  await sleep(40);
  assert.equal(fired, 1, '触发后不得重复触发');
});

await ok('每次 bump 重新计时（有活动就不会超时）', async () => {
  let fired = 0;
  const g = createIdleGuard(60, () => fired++);
  for (let i = 0; i < 4; i++) {
    await sleep(35);
    g.bump();
  }
  assert.equal(fired, 0, '持续有进度时不该超时');
  g.dispose();
});

await ok('dispose 清掉定时器', async () => {
  let fired = 0;
  const g = createIdleGuard(40, () => fired++);
  g.dispose();
  await sleep(80);
  assert.equal(fired, 0, 'dispose 后不得再触发');
  assert.equal(g.settled, true);
});

await ok('dispose 之后迟到的 bump 不得重新装表（真实故障根因）', async () => {
  const track = trackLongTimers();
  try {
    let fired = 0;
    const g = createIdleGuard(1000, () => fired++);
    g.dispose();
    // 模拟并发池里剩下的 worker 在工具已返回后才走到进度回调
    g.bump();
    g.bump();
    assert.equal(track.live.size, 0, `dispose 后不应留下定时器，实际 ${track.live.size} 个`);
    await sleep(20);
    assert.equal(fired, 0);
  } finally {
    track.restore();
  }
});

await ok('dispose 后 fired/settled 状态如实反映', async () => {
  let fired = 0;
  const g = createIdleGuard(30, () => fired++);
  assert.equal(g.fired, false);
  await sleep(60);
  assert.equal(g.fired, true);
  assert.equal(g.settled, false, '触发超时不等于释放');
  g.dispose();
  assert.equal(g.settled, true);
});

console.log(`\n✓ idle-guard 测试通过：${passed} 项`);
