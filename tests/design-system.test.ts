/**
 * ── 统一视觉系统（Design System）契约测试 ──
 *
 * 守住四入口（popup / options / sidepanel / page）共享同一套视觉 token 与组件规范：
 *  1. `tokens.css` 定义了顶栏高度、间距、圆角、表面与阴影 token，且被 `main.css` 引入；
 *  2. 四个入口共用 `.mk-topbar`、`.mk-surface-card`、`.mk-kbd` 等统一原语；
 *  3. 常规卡片不引入裸 `backdrop-blur-` 或全屏无限循环动画（守住 PR #7 基线）。
 *
 * 运行：npx tsx tests/design-system.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel: string): string => readFileSync(resolve(root, 'src', rel), 'utf8');

console.log('\n[DS1] 共享视觉 token 与基础原语');
{
  const tokens = src('assets/tokens.css');
  const main = src('assets/main.css');

  ok('main.css 引入了共享的 tokens.css', () => {
    assert.match(main, /@import\s+['"]\.\/tokens\.css['"];/);
  });

  ok('tokens.css 定义了布局、间距、圆角、表面与阴影 token', () => {
    for (const name of [
      '--mk-header-h:',
      '--mk-control-h:',
      '--mk-space-2:',
      '--mk-space-4:',
      '--mk-radius-control:',
      '--mk-radius-card:',
      '--mk-surface-canvas:',
      '--mk-surface-panel:',
      '--mk-elevation-flat:',
      '--mk-elevation-popover:',
    ]) {
      assert.ok(tokens.includes(name), `tokens.css 缺少 ${name}`);
    }
  });

  ok('tokens.css 导出共享视觉类，且声明不含 backdrop-filter 或无限动画', () => {
    for (const cls of ['.mk-topbar', '.mk-surface-card', '.mk-surface-interactive', '.mk-surface-accent', '.mk-section-eyebrow', '.mk-kbd']) {
      assert.ok(tokens.includes(cls), `tokens.css 缺少 ${cls}`);
    }
    const stripped = tokens.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(stripped, /backdrop-filter/);
    assert.doesNotMatch(stripped, /infinite/);
  });
}

console.log('\n[DS2] 四个入口接入统一视觉系统');
{
  const popup = src('entrypoints/popup/main.tsx');
  const settingsLayout = src('components/options/settings-layout.tsx');
  const workspace = src('components/workspace/workspace.tsx');
  const overview = src('components/bookmark-list/overview-panel.tsx');
  const chat = src('components/chat/chat-panel.tsx');
  const ideas = src('components/ideas/idea-panel.tsx');

  ok('popup / options / workspace（sidepanel + page）共用 .mk-topbar', () => {
    assert.match(popup, /mk-topbar/);
    assert.match(settingsLayout, /mk-topbar/);
    assert.match(workspace, /mk-topbar/);
  });

  ok('popup 宽度自适应（min-w-[320px] w-full），不再锁死 w-[320px] 留下白边', () => {
    assert.match(popup, /min-w-\[320px\]/);
    assert.doesNotMatch(popup, /className="w-\[320px\]"/);
  });

  ok('卡片与提示块统一走 .mk-surface-card / .mk-surface-accent', () => {
    assert.match(popup, /mk-surface-card/);
    assert.match(overview, /mk-surface-card/);
    assert.match(chat, /mk-surface-card/);
    assert.match(ideas, /mk-surface-card/);
  });

  ok('点子面板卡片已去掉裸 backdrop-blur-sm（不绕过浮层玻璃预算）', () => {
    assert.doesNotMatch(ideas, /backdrop-blur-/);
  });
}

console.log(`\n全部通过：${passed} 项 ✔`);
