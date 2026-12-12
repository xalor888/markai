/**
 * ── 聊天客户端超时文案 & 删除卡片防重入守卫测试 ──
 *
 * 运行：npm run test:one -- chat-guards
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatTimeoutMessage } from '../src/lib/ai/client';

let passed = 0;
function ok(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}

console.log('\n[CG1] 超时文案单位换算');

ok('推理模型 480_000ms 首字节超时报「8 分钟」而不是「8000 分钟」', () => {
  const msg = formatTimeoutMessage(false, 480_000, 60_000);
  assert.match(msg, /8 分钟/);
  assert.doesNotMatch(msg, /8000/);
});

ok('普通模型 120_000ms 首字节超时报「120 秒」', () => {
  const msg = formatTimeoutMessage(false, 120_000, 60_000);
  assert.match(msg, /120 秒/);
});

ok('传输中途空闲 60_000ms 超时报「60 秒没有新数据」', () => {
  const msg = formatTimeoutMessage(true, 480_000, 60_000);
  assert.match(msg, /60 秒没有新数据/);
});

console.log('\n[CG2] DeletionCard 批量确认防连点守卫');

ok('DeletionCard 批量确认按钮带同步锁与 executing/confirming 禁用态', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/chat/deletion-card.tsx'), 'utf8');
  assert.match(src, /bulkBusyRef\.current/, '需要同步 ref 锁，防同一 tick 双击重复提交');
  assert.match(src, /disabled=\{checkedPending === 0 \|\| confirming\}/, '执行期间必须禁用批量确认按钮');
  assert.match(src, /finally\(\(\) => \{[\s\S]*bulkBusyRef\.current = false/, '异常或完成后必须释放锁');
});

console.log(`\n✓ chat-guards：${passed} 项全部通过`);
