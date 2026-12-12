/**
 * ── 删除回退目录、标签校验文案与快捷键去重测试 ──
 *
 * 运行：npm run test:one -- dialogs-tags
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ancestorChainOf, resolveFallbackFolderAfterDelete } from '../src/lib/bookmarks/delete-fallback';
import { MAX_TAGS_PER_BOOKMARK, validateTagAddition } from '../src/lib/bookmarks/tags';

type BNode = chrome.bookmarks.BookmarkTreeNode;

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

console.log('\n[DT1] validateTagAddition 标签校验分流');

ok('已有标签时输入空白或纯 # 报「标签不能为空」，不误报重复', () => {
  const r1 = validateTagAddition(['待读'], '   ');
  assert.deepEqual(r1, { ok: false, error: '标签不能为空' });
  const r2 = validateTagAddition(['待读'], '###');
  assert.deepEqual(r2, { ok: false, error: '标签不能为空' });
});

ok('大小写不同的重复标签报「已经有这个标签了」', () => {
  const r = validateTagAddition(['React'], 'react');
  assert.deepEqual(r, { ok: false, error: '已经有这个标签了' });
});

ok('达到上限时添加新标签报「每个书签最多 N 个标签」，不再误报重复', () => {
  const full = Array.from({ length: MAX_TAGS_PER_BOOKMARK }, (_, i) => `t${i}`);
  const r = validateTagAddition(full, 'brand-new');
  assert.deepEqual(r, { ok: false, error: `每个书签最多 ${MAX_TAGS_PER_BOOKMARK} 个标签` });
});

ok('合法新标签正常追加并去除前缀 #', () => {
  const r = validateTagAddition(['前端'], '#TypeScript');
  assert.deepEqual(r, { ok: true, next: ['前端', 'TypeScript'] });
});

console.log('\n[DT2] 删除文件夹后的回退父目录');

const treeBefore: BNode[] = [
  {
    id: '1',
    parentId: '0',
    title: '书签栏',
    syncing: false,
    children: [
      {
        id: '10',
        parentId: '1',
        title: '工作',
        syncing: false,
        children: [
          {
            id: '100',
            parentId: '10',
            title: '前端',
            syncing: false,
            children: [
              { id: '1000', parentId: '100', title: 'React', syncing: false, children: [] },
            ],
          },
        ],
      },
    ],
  },
];

ok('删掉正在查看的子文件夹 1000，回退到直接父目录 100（不是书签栏 1）', () => {
  const ancestors = ancestorChainOf(treeBefore, '1000');
  assert.deepEqual(ancestors, ['100', '10', '1']);
  const treeAfter: BNode[] = [
    {
      id: '1',
      parentId: '0',
      title: '书签栏',
      syncing: false,
      children: [
        {
          id: '10',
          parentId: '1',
          title: '工作',
          syncing: false,
          children: [{ id: '100', parentId: '10', title: '前端', syncing: false, children: [] }],
        },
      ],
    },
  ];
  assert.equal(resolveFallbackFolderAfterDelete('1000', ancestors, treeAfter), '100');
});

ok('批量删掉父文件夹 100（连带子树 1000），查看 1000 时回退到最近存活祖先 10', () => {
  const ancestors = ancestorChainOf(treeBefore, '1000');
  const treeAfter: BNode[] = [
    {
      id: '1',
      parentId: '0',
      title: '书签栏',
      syncing: false,
      children: [{ id: '10', parentId: '1', title: '工作', syncing: false, children: [] }],
    },
  ];
  assert.equal(resolveFallbackFolderAfterDelete('1000', ancestors, treeAfter), '10');
});

ok('原查看文件夹未被删时保持不变', () => {
  const ancestors = ancestorChainOf(treeBefore, '10');
  assert.equal(resolveFallbackFolderAfterDelete('10', ancestors, treeBefore), '10');
});

console.log('\n[DT3] 界面细节守卫');

ok('Workspace 只保留一处「?」快捷键监听，避免重复触发', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/workspace/workspace.tsx'), 'utf8');
  const matches = src.match(/e\.key\s*(?:===|!==)\s*'\?'/g) ?? [];
  assert.equal(matches.length, 1, `应只有 1 处 ? 监听，实际 ${matches.length}`);
});

ok('BookmarkList 标签栏对 #标签 搜索同样显示「清除筛选」按钮', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/bookmark-list/bookmark-list.tsx'), 'utf8');
  assert.match(src, /\{effectiveTag && \(\s*<button[\s\S]*?清除筛选/);
});

console.log(`\n✓ dialogs-tags：${passed} 项全部通过`);
