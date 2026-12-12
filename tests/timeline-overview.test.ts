/**
 * ── 概览跳转 & 时间线「最近打开」口径一致性测试 ──
 *
 * 运行：npm run test:one -- timeline-overview
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  filterTimelineByRange,
  timelineDisplayTime,
  type TimelineItem,
} from '../src/lib/bookmarks/timeline';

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

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 12, 15, 30, 0).getTime();

const items: TimelineItem[] = [
  // 两年前收藏，今天刚打开
  {
    id: 'old-opened-today',
    title: '老书签今日重访',
    url: 'https://old.example',
    dateAdded: NOW - 700 * DAY,
    dateLastUsed: NOW - 30 * 60 * 1000,
    path: '书签栏',
  },
  // 今天收藏，但从未打开过
  {
    id: 'added-today-never-opened',
    title: '今天刚收藏',
    url: 'https://new.example',
    dateAdded: NOW - 60 * 60 * 1000,
    path: '书签栏',
  },
  // 5 天前收藏，3 天前打开
  {
    id: 'opened-3d-ago',
    title: '三天前打开',
    url: 'https://mid.example',
    dateAdded: NOW - 5 * DAY,
    dateLastUsed: NOW - 3 * DAY,
    path: '书签栏',
  },
];

console.log('\n[TO1] filterTimelineByRange 按口径过滤');

ok('默认（收藏时间）：today 只命中今天收藏的条目', () => {
  const res = filterTimelineByRange(items, 'today', NOW);
  assert.deepEqual(res.map((i) => i.id), ['added-today-never-opened']);
});

ok('最近打开（dateLastUsed）：today 命中两年前收藏但今天打开的条目，排除未打开条目', () => {
  const byLastUsed = (it: TimelineItem) => it.dateLastUsed || 0;
  const today = filterTimelineByRange(items, 'today', NOW, byLastUsed);
  assert.deepEqual(today.map((i) => i.id), ['old-opened-today']);

  const week = filterTimelineByRange(items, '7d', NOW, byLastUsed);
  assert.deepEqual(week.map((i) => i.id), ['old-opened-today', 'opened-3d-ago']);

  const all = filterTimelineByRange(items, 'all', NOW, byLastUsed);
  assert.equal(all.length, 3, 'all 范围保留所有条目（含未打开过的）');
});

console.log('\n[TO2] timelineDisplayTime 行内时间与排序一致');

ok('recent 排序展示 dateLastUsed 与「上次打开于」前缀', () => {
  const t = timelineDisplayTime(items[0]!, 'recent');
  assert.equal(t.ms, items[0]!.dateLastUsed);
  assert.equal(t.prefix, '上次打开于');

  const missing = timelineDisplayTime(items[1]!, 'recent');
  assert.equal(missing.ms, 0);
  assert.equal(missing.unknownLabel, '打开时间未知');
});

ok('newest / oldest 排序展示 dateAdded 与「收藏于」前缀', () => {
  const t = timelineDisplayTime(items[0]!, 'newest');
  assert.equal(t.ms, items[0]!.dateAdded);
  assert.equal(t.prefix, '收藏于');
});

console.log('\n[TO3] 面板与概览入口接线守卫');

ok('TimelinePanel：最近打开范围过滤同口径、无 backdrop-blur、且处理搜索+范围组合空态', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/bookmark-list/timeline-panel.tsx'), 'utf8');
  assert.match(src, /filterTimelineByRange\(sorted,\s*range,\s*Date\.now\(\),\s*timeOf\)/);
  assert.doesNotMatch(src, /backdrop-blur/, '时间线吸顶组头不应使用 backdrop-blur');
  assert.match(src, /sorted\.length > 0 && range !== 'all'/, '搜索+范围无结果但全部时间有命中时必须给出「查看全部时间」出口');
});

ok('BookmarkList：概览「今天新增」切入时间线，点击「全部」展示全部根文件夹', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/bookmark-list/bookmark-list.tsx'), 'utf8');
  assert.match(src, /const showToday = \(\) => \{\s*setOverview\(false\);\s*setSortBy\('time'\);/);
  assert.match(src, /browsing\s*\?\s*selectedFolderId\s*\?\s*children\s*:\s*roots/);
});

console.log(`\n✓ timeline-overview：${passed} 项全部通过`);
