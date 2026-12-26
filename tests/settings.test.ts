/**
 * ── 设置页重做的回归测试 ──
 *
 * 这次重做要守住三件事，而且三件都是"改坏了肉眼看不出来"的那类：
 *  1. **不能丢功能**：全部设置行、14 个分区、全部 id 与 data 锚点都还在；
 *  2. **不能把卡顿带回来**：设置页不挂玻璃/背景模糊，不跑无限动画，
 *     背景层不再有循环位移动画；
 *  3. **输入去抖不能丢字**：停止输入后写一次，失焦/卸载前必须 flush。
 *
 * 运行：npx tsx tests/settings.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDebouncedCommit } from '../src/components/options/use-debounced-text';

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

/** 可手动推进的假时钟：去抖的时序必须可复现，不能靠真实 setTimeout 等 */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    clock: {
      schedule: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      cancel: (id: number) => {
        timers.delete(id);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}

console.log('\n[S1] 文本输入去抖');
{
  ok('连续输入只在停止 300ms 后写一次，写的是最后一个值', () => {
    const written: string[] = [];
    const f = fakeClock();
    const d = createDebouncedCommit((v) => written.push(v), 300, f.clock);
    for (const v of ['s', 'sk', 'sk-', 'sk-1']) {
      d.push(v);
      f.advance(100);
    }
    assert.deepEqual(written, [], '输入过程中不该落库');
    f.advance(250);
    assert.deepEqual(written, ['sk-1'], '停止输入后写一次，且是最新值');
  });

  ok('每次新输入都会重置计时（不会在连打时中途落库）', () => {
    const written: string[] = [];
    const f = fakeClock();
    const d = createDebouncedCommit((v) => written.push(v), 300, f.clock);
    d.push('a');
    f.advance(290);
    d.push('ab');
    f.advance(290);
    assert.deepEqual(written, [], '第二次输入把计时推后了');
    f.advance(20);
    assert.deepEqual(written, ['ab']);
  });

  ok('失焦 flush 立刻写入，不等去抖', () => {
    const written: string[] = [];
    const f = fakeClock();
    const d = createDebouncedCommit((v) => written.push(v), 300, f.clock);
    d.push('https://api.example.com');
    d.flush();
    assert.deepEqual(written, ['https://api.example.com']);
    assert.equal(f.pending(), 0, 'flush 后不能留下定时器（否则会重复写一次）');
    f.advance(1000);
    assert.deepEqual(written, ['https://api.example.com'], '不能写两次');
  });

  ok('没有待写入时 flush 是空操作（切页不会产生多余写入）', () => {
    const written: string[] = [];
    const f = fakeClock();
    const d = createDebouncedCommit((v) => written.push(v), 300, f.clock);
    d.flush();
    assert.deepEqual(written, []);
    assert.equal(d.pending(), false);
  });

  ok('cancel 丢弃待写入值（恢复默认时不该把旧草稿写回去）', () => {
    const written: string[] = [];
    const f = fakeClock();
    const d = createDebouncedCommit((v) => written.push(v), 300, f.clock);
    d.push('draft');
    d.cancel();
    f.advance(1000);
    assert.deepEqual(written, []);
    assert.equal(d.pending(), false);
  });
}

console.log('\n[S2] 设置页结构：功能一项都不能少');
{
  const form = src('components/options/config-form.tsx');
  const layout = src('components/options/settings-layout.tsx');
  const primitives = src('components/options/setting-primitives.tsx');

  ok('导航仍列出全部分区（14 个），顺序与页面一致', () => {
    // 只取 SETTINGS_SECTIONS 那一段，避免把 GROUPS 的 id 也数进来
    const sectionList = layout.slice(
      layout.indexOf('export const SETTINGS_SECTIONS'),
      layout.indexOf('const GROUPS'),
    );
    const ids = [...sectionList.matchAll(/\{ id: '([a-z]+)', label: '/g)].map((m) => m[1]);
    assert.deepEqual(ids, [
      'health',
      'ai',
      'search',
      'context',
      'agent',
      'organize',
      'memory',
      'personalize',
      'ideas',
      'external',
      'appearance',
      'pet',
      'data',
      'security',
    ]);
    // 页面里每一节都要真的挂上（只登记导航等于空链接）
    for (const id of ids) {
      assert.ok(
        form.includes(`id="${id}"`) || form.includes(`id={`) || form.includes(`<${id}`),
        `导航里的 ${id} 在页面里找不到`,
      );
    }
  });

  ok('设置搜索空态不卸载 children：搜错一次后换词还能继续搜', () => {
    assert.match(layout, /\{noMatch && \(/);
    assert.match(layout, /\{children\}/);
    assert.doesNotMatch(layout, /noMatch \? \([\s\S]*?\) : \(\s*children\s*\)/);
    assert.match(layout, /Object\.values\(visibleSections\)\.some\(Boolean\)/);
  });

  ok('自动整理设置独立成区，子设置与主开关用同一套嵌套缩进', () => {
    assert.match(form, /<SettingsSection\s[\s\S]{0,200}id="organize"/);
    assert.match(form, /<SettingRow\s+nested\s+label="自动整理到哪个根目录"/);
    assert.match(primitives, /nested\?: boolean/);
  });

  ok('自动整理子项关掉总开关时禁用而不是卸载（搜索得到、看得到）', () => {
    assert.match(form, /disabled=\{!\(config\.autoOrganizeNew \?\? true\)\}/);
    assert.doesNotMatch(form, /\{\(config\.autoOrganizeNew \?\? true\) && \(\s*<>/);
  });

  ok('小屏的搜索框也挂了 ref：窄屏 ⌘K / / / Esc 才能用', () => {
    assert.match(layout, /mobileSearchRef/);
    assert.match(layout, /ref=\{mobileSearchRef\}/);
  });

  ok('关键控件 id 与测试锚点全部保留', () => {
    for (const id of ['provider', 'base-url', 'api-key', 'model', 'custom-headers', 'address-name', 'verbosity', 'proactivity']) {
      assert.ok(form.includes(`id="${id}"`), `缺少控件 ${id}`);
    }
    for (const testId of ['ideas-source', 'ideas-seen-count', 'ideas-reset-cooldown', 'export-html', 'export-json']) {
      assert.ok(
        form.includes(testId) || src('components/options/ideas-settings.tsx').includes(testId),
        `缺少测试锚点 ${testId}`,
      );
    }
  });

  ok('个性化三项仍然写回配置（不是只画控件不保存）', () => {
    assert.match(form, /update\(\{ addressName: e\.target\.value \}\)/);
    assert.match(form, /update\(\{ verbosity:/);
    assert.match(form, /update\(\{ proactivity:/);
  });

  ok('分区与行仍输出搜索/高亮依赖的 data 锚点', () => {
    assert.match(primitives, /data-settings-section=\{id\}/);
    assert.match(primitives, /data-setting-row/);
    assert.match(layout, /data-nav-id=\{s\.id\}/);
  });

  ok('大列表分页：记忆列表只渲染前 N 条，并给出"还能看多少"', () => {
    assert.match(form, /memories\.slice\(0, memoryVisible\)/, '记忆列表必须分页渲染');
    assert.match(form, /再显示 \d+ 条/, '必须有继续加载的出口');
    assert.match(form, /显示 \{Math\.min\(memoryVisible, memories\.length\)\} \/ \{memories\.length\} 条/);
  });

  ok('文本输入全部走去抖字段（不是每键 update）', () => {
    for (const id of ['base-url', 'api-key', 'model', 'address-name', 'custom-headers']) {
      const idx = form.indexOf(`id="${id}"`);
      assert.ok(idx > 0, `找不到 ${id}`);
      const window = form.slice(idx, idx + 600);
      assert.match(window, /onChange=\{[\w.]+\.onChange\}|onChange=\{\(e\) => \{\s*\n\s*headersField\.onChange/, `${id} 仍在逐键写配置`);
    }
  });
}

console.log('\n[S3] 卡顿回归：装饰层不许回来');
{
  const css = src('assets/main.css');
  const appearance = src('assets/appearance.css');
  const layout = src('components/options/settings-layout.tsx');
  const primitives = src('components/options/setting-primitives.tsx');

  ok('设置页外壳与分区不再挂玻璃类（每张卡片一层背景模糊是卡顿主因）', () => {
    assert.doesNotMatch(layout, /mk-pane/);
    assert.doesNotMatch(primitives, /mk-pane/);
  });

  ok('设置页 CSS 不含舞台、玻璃、滚动边缘与顺次入场', () => {
    // 用正则加词边界：`.mk-pane` 是 `.mk-panel` 的前缀，纯 includes 会误报
    const dead = [
      /\.mk-stage\b/,
      /\.mk-pane\b/,
      /\.mk-scroll-edge\b/,
      /\.mk-section-enter\b/,
      /@keyframes mk-stage-drift\b/,
    ];
    for (const re of dead) {
      assert.doesNotMatch(css, re, `${re} 仍留在 main.css 里（设置页已不用它）`);
    }
  });

  ok('背景层不再做循环位移动画（实测这一条就能造成 400ms 长帧）', () => {
    assert.doesNotMatch(appearance, /mk-aurora-drift/);
    // 注释里会提到这条动画，所以只查声明，不查注释
    assert.doesNotMatch(appearance, /^\s*background-position\s*:/m);
    // 静态渐变仍在：去掉的只是动画，不是背景本身
    assert.match(appearance, /\.mk-bg-aurora\s*\{[\s\S]*?radial-gradient/);
  });

  ok('设置页里的宠物预览静止时暂停动画，悬停才播', () => {
    const pet = src('components/options/pet-settings.tsx');
    assert.match(pet, /data-pet-preview/, '预览容器要有可被 CSS 命中的标记');
    assert.match(css, /\[data-pet-preview\] \.pet-fx/);
    assert.match(css, /animation-play-state: paused/);
    assert.match(css, /\[data-pet-preview\]:hover[\s\S]*?animation-play-state: running/);
  });

  ok('组件里没有绕过 token 的裸背景模糊', () => {
    for (const rel of [
      'components/options/settings-layout.tsx',
      'components/options/setting-primitives.tsx',
      'components/options/appearance-settings.tsx',
    ]) {
      assert.doesNotMatch(src(rel), /backdrop-filter/, `${rel} 直接写了 backdrop-filter`);
    }
  });

  ok('搜索过滤走 useDeferredValue（输入不等待全量过滤）', () => {
    assert.match(layout, /useDeferredValue/);
    assert.match(layout, /query=\{deferredQuery\}/);
  });
}

console.log(`\n全部通过：${passed} 项 ✔`);
