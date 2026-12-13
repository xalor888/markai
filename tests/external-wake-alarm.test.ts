/**
 * ── 对外接口的 Service Worker 唤醒闹钟 ──
 *
 * 真实缺陷（用户可见）：桥和扩展都"启用着"，但每条 CLI/MCP 命令都在 150 秒后超时。
 * 根因是 MV3 的 Service Worker 空闲约 30 秒就被回收，长轮询只能延长在途那一次请求，
 * 并不是保活；SW 一死，内存里的轮询循环就没了，且**没有任何事件能把它叫回来**。
 *
 * 修法用 `chrome.alarms`：浏览器到点主动启动 SW 并派发 onAlarm。
 * 这里锁住三条最容易退化的性质：
 *  1. 启用时必须真的创建周期闹钟（周期为 Chrome 允许的最小 0.5 分钟）；
 *  2. 已存在同类闹钟时**不能**重复 create —— 重复创建会把下次触发时间一直后推，
 *     闹钟等于永远不响；
 *  3. 关闭时必须 clear，不能留一个空转的闹钟。
 */
import assert from 'node:assert/strict';

interface FakeAlarm {
  name: string;
  periodInMinutes?: number;
}

const alarms = new Map<string, FakeAlarm>();
const created: Array<{ name: string; periodInMinutes?: number }> = [];
let cleared: string[] = [];

(globalThis as Record<string, unknown>).chrome = {
  alarms: {
    async get(name: string) {
      return alarms.get(name);
    },
    async create(name: string, info: { periodInMinutes?: number }) {
      created.push({ name, ...info });
      alarms.set(name, { name, ...info });
    },
    async clear(name: string) {
      cleared.push(name);
      return alarms.delete(name);
    },
    onAlarm: { addListener: () => {} },
  },
};

const { EXTERNAL_WAKE_ALARM, syncWakeAlarm } = await import('../src/lib/external/register');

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

console.log('external wake alarm');

await ok('启用时创建周期闹钟（0.5 分钟）', async () => {
  await syncWakeAlarm({ enabled: true, port: 8787, token: 'x'.repeat(32), allowWrites: false });
  const alarm = alarms.get(EXTERNAL_WAKE_ALARM);
  assert.ok(alarm, '接口启用后没有创建唤醒闹钟：SW 被回收就再也不会醒来');
  assert.equal(alarm?.periodInMinutes, 0.5, '闹钟周期必须是 Chrome 允许的最小值');
});

await ok('已存在且周期正确时不重复创建', async () => {
  created.length = 0;
  await syncWakeAlarm({ enabled: true, port: 8787, token: 'x'.repeat(32), allowWrites: false });
  assert.equal(created.length, 0, '重复 create 会把下次触发一直后推，闹钟永远不会响');
});

await ok('周期被改坏时会纠正', async () => {
  created.length = 0;
  alarms.set(EXTERNAL_WAKE_ALARM, { name: EXTERNAL_WAKE_ALARM, periodInMinutes: 5 });
  await syncWakeAlarm({ enabled: true, port: 8787, token: 'x'.repeat(32), allowWrites: false });
  assert.equal(created.length, 1, '周期不对时应当重建一次');
  assert.equal(alarms.get(EXTERNAL_WAKE_ALARM)?.periodInMinutes, 0.5);
});

await ok('关闭时清掉闹钟', async () => {
  cleared = [];
  await syncWakeAlarm({ enabled: false, port: 8787, token: 'x'.repeat(32), allowWrites: false });
  assert.deepEqual(cleared, [EXTERNAL_WAKE_ALARM], '接口关闭后闹钟必须被清掉，不能空转');
  assert.equal(alarms.has(EXTERNAL_WAKE_ALARM), false);
});

await ok('没有配置时也是清掉而不是创建', async () => {
  cleared = [];
  created.length = 0;
  await syncWakeAlarm(null);
  assert.deepEqual(cleared, [EXTERNAL_WAKE_ALARM]);
  assert.equal(created.length, 0);
});

console.log(`\n${passed} passed`);
