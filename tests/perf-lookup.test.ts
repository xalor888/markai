/**
 * ── 大库索引查找 & 关闭态对话框惰性计算测试 ──
 *
 * 运行：npm run test:one -- perf-lookup
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildNodeMap, buildTitlePathMap, findNode, resolveTitlePath } from '../src/stores/bookmarkStore';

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

const roots: BNode[] = [
  {
    id: '1',
    parentId: '0',
    title: '书签栏',
    syncing: false,
    children: [
      {
        id: '10',
        parentId: '1',
        title: '技术',
        syncing: false,
        children: [
          { id: '100', parentId: '10', title: 'React', url: 'https://react.dev', syncing: false },
          { id: '101', parentId: '10', title: '', url: 'https://untitled.dev', syncing: false },
        ],
      },
      {
        id: '20',
        parentId: '1',
        title: '',
        syncing: false,
        children: [
          { id: '200', parentId: '20', title: 'Note', url: 'https://note.dev', syncing: false },
        ],
      },
    ],
  },
  {
    id: '2',
    parentId: '0',
    title: '其他书签',
    syncing: false,
    children: [],
  },
];

console.log('\n[PL1] buildNodeMap 与 buildTitlePathMap 等价性');

ok('buildNodeMap 覆盖全部节点且保持 DFS 顺序', () => {
  const map = buildNodeMap(roots);
  assert.deepEqual([...map.keys()], ['1', '10', '100', '101', '20', '200', '2']);
  for (const id of map.keys()) {
    assert.equal(map.get(id), findNode(roots, id));
  }
  assert.equal(map.get('missing'), undefined);
});

ok('buildTitlePathMap 与 resolveTitlePath 对每个节点完全一致（含空标题兜底）', () => {
  const paths = buildTitlePathMap(roots);
  for (const id of ['1', '10', '100', '101', '20', '200', '2']) {
    assert.equal(paths.get(id), resolveTitlePath(roots, id), `节点 ${id} 路径应一致`);
  }
  assert.equal(paths.get('20'), '书签栏 / (未命名)');
});

console.log('\n[PL2] 关闭态对话框不空跑全树遍历守卫');

ok('CommandPalette：未挂载时跳过全树扁平化与分组', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/command/command-palette.tsx'), 'utf8');
  assert.match(src, /if \(!presence\.mounted\) return EMPTY_COMMANDS;/);
  assert.match(src, /if \(!enabled\) return EMPTY_PALETTE_GROUPS;/);
});

ok('CleanupSheet：关闭态跳过分类扫描与大字符串签名拼接', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/ideas/cleanup-sheet.tsx'), 'utf8');
  assert.match(src, /open \? computeCleanupCategories\(roots, Date\.now\(\), probed\) : \[\]/);
  assert.match(src, /open \|\| probed !== undefined/);
});

ok('IdeaPanel：关闭态跳过全库画像与库规模签名遍历', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/ideas/idea-panel.tsx'), 'utf8');
  assert.match(src, /open \? buildLibraryProfile\(roots, Date\.now\(\)\) : EMPTY_LIBRARY_PROFILE/);
  assert.match(src, /if \(!open\) return '';/);
});

ok('OrganizeLogDialog：关闭态不挂载 StagedBatchesCard 且吸顶条不用 backdrop-blur', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/organize/organize-log-dialog.tsx'), 'utf8');
  assert.match(src, /\{open && <StagedBatchesCard/);
  assert.doesNotMatch(src, /backdrop-blur/);
});

ok('BookmarkList：列表行不再逐行调用 findNode/resolveTitlePath', () => {
  const src = readFileSync(join(process.cwd(), 'src/components/bookmark-list/bookmark-list.tsx'), 'utf8');
  assert.match(src, /const nodeMap = useMemo\(\(\) => buildNodeMap\(roots\), \[roots\]\)/);
  assert.match(src, /const titlePathMap = useMemo\(\(\) => buildTitlePathMap\(roots\), \[roots\]\)/);
  assert.doesNotMatch(src, /function folderPath\(/);
});

console.log(`\n✓ perf-lookup：${passed} 项全部通过`);
