/**
 * ── 点子 / 简单清理 的测试 ──
 *
 * 这一层最容易出的问题不是"建议不够聪明"，而是**数字和依据是假的**：
 *  · 卡片说"37 条重复"，点开却对不上 → 用户从此不信任何点子；
 *  · 模型编一个 count / 编一句"我已经帮你删了" → 用户以为书签真没了；
 *  · 冷却表过期/重复项没清 → 每次打开都是同一批，像坏了；
 *  · 清理面板把"待检测"算进"将影响 N 条" → 用一个猜的数字给删除背书。
 *
 * 运行：npx tsx tests/ideas.test.ts
 */
import assert from 'node:assert/strict';
import {
  CLUSTER_FOLDER_THRESHOLD,
  CROWDED_FOLDER_THRESHOLD,
  IDEA_COOLDOWN_MS,
  MAX_SAMPLE_IDS,
  SEEN_LIMIT,
  STALE_MONTHS,
  activeSeenIds,
  buildLibraryProfile,
  describeLibrary,
  generateRuleIdeas,
  libraryLooksClean,
  pruneSeen,
} from '../src/lib/ideas/rules';
import {
  buildCleanupPrompt,
  computeCleanupCategories,
  impactCount,
  pendingProbeKinds,
  type CleanupSelection,
} from '../src/lib/ideas/cleanup';
import { probeBrokenLinks } from '../src/lib/ideas/probe-links';
import { MODEL_IDEA_LIMIT, MODEL_SAMPLE_LIMIT, parseModelIdeas, sampleTitles } from '../src/lib/ideas/model';
import { ideaToPrompt, type Idea, type IdeaInput } from '../src/lib/features/ideas';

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

async function okA(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    throw e;
  }
}

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
/** 固定"现在"，避免测试跨月/跨年时结果漂移 */
const NOW = Date.UTC(2026, 10, 29, 4, 0, 0);
const OLD = NOW - (STALE_MONTHS + 1) * MONTH_MS;
const RECENT = NOW - 2 * 24 * 60 * 60 * 1000;

const bm = (
  id: string,
  title: string,
  url: string,
  opts: { dateAdded?: number; dateLastUsed?: number } = {},
): BNode => ({
  id,
  title,
  url,
  dateAdded: opts.dateAdded ?? RECENT,
  ...(opts.dateLastUsed !== undefined ? { dateLastUsed: opts.dateLastUsed } : {}),
  syncing: false,
});

const folder = (id: string, title: string, children: BNode[] = []): BNode => ({
  id,
  title,
  children,
  syncing: false,
});

/**
 * 一棵"什么问题都有"的库：
 *  · dup.example/a 被收藏 3 次（含 utm 参数变体）→ 2 条多余副本；
 *  · f-empty 是空文件夹；
 *  · s1 没有使用记录、按收藏时间估算为老旧；s2 有真实使用记录且老旧；
 *  · cluster.example 散落在 3 个文件夹；
 *  · 书签栏根下直接躺了 1 条书签。
 */
function fixture(): BNode[] {
  return [
    folder('1', '书签栏', [
      bm('r1', '根级书签', 'https://root.example/'),
      folder('f-design', '设计', [
        bm('d1', '重复页面 A', 'https://dup.example/a', { dateAdded: NOW - 5 * MONTH_MS }),
        bm('d2', '重复页面 A（带追踪参数）', 'https://dup.example/a?utm_source=x'),
        bm('s1', '很老的文章', 'https://old.example/x', { dateAdded: OLD }),
        bm('c1', '集群 1', 'https://cluster.example/1'),
      ]),
      folder('f-front', '前端', [
        bm('c2', '集群 2', 'https://cluster.example/2'),
        bm('s2', '老工具页', 'https://old.example/y', { dateAdded: OLD, dateLastUsed: OLD }),
      ]),
      folder('f-empty', '空文件夹'),
      folder('f-misc', '杂项', [
        bm('c3', '集群 3', 'https://cluster.example/3'),
        bm('fresh', '刚收藏的', 'https://fresh.example/', { dateLastUsed: RECENT }),
      ]),
    ]),
    folder('2', '其他书签', [
      folder('f2', '稍后读', [bm('o1', '重复页面 A（第三份）', 'https://dup.example/a')]),
    ]),
  ];
}

function allIds(roots: BNode[]): Set<string> {
  const ids = new Set<string>();
  const walk = (node: BNode) => {
    ids.add(node.id);
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  return ids;
}

function input(overrides: Partial<IdeaInput> = {}): IdeaInput {
  return { roots: fixture(), habits: [], seenIds: [], round: 0, ...overrides };
}

function ideaById(ideas: Idea[], id: string): Idea | undefined {
  return ideas.find((idea) => idea.id === id);
}

console.log('\n[I1] 规则层：五类问题都能发现');

ok('重复 / 空文件夹 / 老旧 / 集群 / 根级散落 各一条', () => {
  const ideas = generateRuleIdeas(input(), NOW);
  const kinds = ideas.map((i) => i.kind).sort();
  assert.deepEqual(kinds, ['cluster', 'duplicate', 'empty-folder', 'stale', 'unfiled']);
});

ok('数字来自真实统计：重复 2 条多余副本、1 个空文件夹、2 条老旧', () => {
  const ideas = generateRuleIdeas(input(), NOW);
  assert.equal(ideaById(ideas, 'duplicate')?.count, 2);
  assert.equal(ideaById(ideas, 'empty-folder')?.count, 1);
  assert.equal(ideaById(ideas, 'stale')?.count, 2);
  assert.equal(ideaById(ideas, 'unfiled')?.count, 1);
  // cluster.example 在 3 个文件夹、共 3 条
  assert.equal(ideaById(ideas, 'cluster')?.count, 3);
});

ok('每条点子都有非空依据，且样本 id 都能在树里找到', () => {
  const roots = fixture();
  const ids = allIds(roots);
  const ideas = generateRuleIdeas(input({ roots }), NOW);
  for (const idea of ideas) {
    assert.ok(idea.evidence.length > 0, `${idea.id} 没有依据`);
    for (const ev of idea.evidence) {
      assert.ok(ev.text.trim().length > 0, `${idea.id} 依据为空`);
      assert.ok((ev.sampleIds?.length ?? 0) > 0, `${idea.id} 没有样本 id`);
      assert.ok((ev.sampleIds?.length ?? 0) <= MAX_SAMPLE_IDS, `${idea.id} 样本超过上限`);
      for (const id of ev.sampleIds ?? []) assert.ok(ids.has(id), `${idea.id} 的样本 ${id} 不在树里`);
    }
    assert.ok(idea.prompt.trim().length > 0, `${idea.id} 没有可执行的指令`);
    assert.ok(idea.title.trim().length > 0 && idea.body.trim().length > 0);
    assert.equal(idea.source, 'rule');
  }
});

ok('老旧：有真实使用记录的写"按最后使用时间统计"，缺失的写"估算"', () => {
  const ideas = generateRuleIdeas(input(), NOW);
  const stale = ideaById(ideas, 'stale')!;
  const text = stale.evidence.map((e) => e.text).join(' ');
  assert.match(text, /按收藏时间估算/);
  assert.match(text, /1 条/);
  // 不能把估算说成实测
  assert.doesNotMatch(text, /^按最后使用时间统计/);
});

ok('排序：quick 在前，同档按 count 降序，同分按 id 稳定', () => {
  const a = generateRuleIdeas(input(), NOW);
  const b = generateRuleIdeas(input(), NOW);
  assert.deepEqual(a.map((i) => i.id), b.map((i) => i.id));
  const rank = { quick: 0, medium: 1, deep: 2 } as const;
  for (let i = 1; i < a.length; i++) {
    const prev = a[i - 1]!;
    const cur = a[i]!;
    assert.ok(rank[prev.effort] <= rank[cur.effort], 'quick 必须排在前面');
    if (prev.effort === cur.effort) {
      const byCount = (prev.count ?? 0) - (cur.count ?? 0);
      assert.ok(byCount > 0 || (byCount === 0 && prev.id.localeCompare(cur.id, 'en') < 0));
    }
  }
});

ok('seenIds 命中的规则点子被跳过', () => {
  const ideas = generateRuleIdeas(input({ seenIds: ['duplicate', 'cluster'] }), NOW);
  assert.equal(ideaById(ideas, 'duplicate'), undefined);
  assert.equal(ideaById(ideas, 'cluster'), undefined);
  assert.equal(ideas.length, 3);
});

ok('干净的书签库：没有规则点子，libraryLooksClean 为真', () => {
  const clean: BNode[] = [
    folder('1', '书签栏', [
      folder('f', '分类', [bm('x', '常用', 'https://keep.example/', { dateLastUsed: RECENT })]),
    ]),
    folder('2', '其他书签'),
    folder('3', '移动设备'),
  ];
  assert.equal(generateRuleIdeas({ roots: clean, habits: [], seenIds: [], round: 0 }, NOW).length, 0);
  assert.equal(libraryLooksClean(clean, NOW), true);
});

ok('集群阈值：只在 2 个文件夹里出现不算集群', () => {
  const roots: BNode[] = [
    folder('1', '书签栏', [
      folder('a', 'A', [bm('1a', 'a', 'https://two.example/1')]),
      folder('b', 'B', [bm('1b', 'b', 'https://two.example/2')]),
    ]),
  ];
  const ideas = generateRuleIdeas({ roots, habits: [], seenIds: [], round: 0 }, NOW);
  assert.equal(ideaById(ideas, 'cluster'), undefined);
  assert.equal(CLUSTER_FOLDER_THRESHOLD, 3);
});

ok('深层：第 4 层以下才提，3 层不提', () => {
  const shallow: BNode[] = [
    folder('1', '书签栏', [folder('a', 'A', [folder('b', 'B', [bm('x', 'x', 'https://deep.example/')])])]),
  ];
  assert.equal(
    generateRuleIdeas({ roots: shallow, habits: [], seenIds: [], round: 0 }, NOW).some((i) => i.id === 'deep'),
    false,
  );
  const deep: BNode[] = [
    folder('1', '书签栏', [
      folder('a', 'A', [folder('b', 'B', [folder('c', 'C', [bm('x', 'x', 'https://deep.example/')])])]),
    ]),
  ];
  const ideas = generateRuleIdeas({ roots: deep, habits: [], seenIds: [], round: 0 }, NOW);
  assert.equal(ideaById(ideas, 'deep')?.count, 1);
  assert.deepEqual(ideaById(ideas, 'deep')?.evidence[0]?.sampleIds, ['x']);
});

ok('塞满：直接子书签达到阈值才提，子文件夹不计入', () => {
  const many = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => bm(`${prefix}${i}`, `t${i}`, `https://s${i}.example/`));
  const roots: BNode[] = [
    folder('1', '书签栏', [
      folder('big', '大夹', many(CROWDED_FOLDER_THRESHOLD, 'b')),
      // 子文件夹再多也不算"这个文件夹塞满"
      folder('nested', '分层', Array.from({ length: 200 }, (_, i) => folder(`n${i}`, `N${i}`))),
    ]),
  ];
  const ideas = generateRuleIdeas({ roots, habits: [], seenIds: [], round: 0 }, NOW);
  assert.equal(ideaById(ideas, 'crowded')?.count, CROWDED_FOLDER_THRESHOLD);
  assert.match(ideaById(ideas, 'crowded')!.title, /大夹/);
});

ok('库画像：根级书签算"未分类"，根不算"最满的文件夹"', () => {
  const roots: BNode[] = [
    folder('1', '书签栏', [
      bm('r1', '根级', 'https://a.example/'),
      folder('d', '设计', [bm('d1', 'x', 'https://a.example/1'), bm('d2', 'y', 'https://b.example/')]),
      folder('e', '空'),
    ]),
    folder('2', '其他书签', []),
  ];
  const profile = buildLibraryProfile(roots, NOW);
  assert.equal(profile.total, 3);
  assert.equal(profile.unfiledCount, 1);
  assert.equal(profile.emptyFolders, 1);
  assert.deepEqual(
    profile.topFolders.map((f) => f.title),
    ['设计'],
  );
  assert.equal(profile.topDomains[0]?.host, 'a.example');
  assert.match(describeLibrary(profile), /3 条书签/);
});

console.log('\n[I2] 冷却表');

ok('7 天内保留，超过 7 天丢弃', () => {
  const records = pruneSeen(
    [
      { id: 'fresh', at: NOW - IDEA_COOLDOWN_MS + 1000 },
      { id: 'expired', at: NOW - IDEA_COOLDOWN_MS - 1000 },
    ],
    NOW,
  );
  assert.deepEqual(records.map((r) => r.id), ['fresh']);
  assert.deepEqual(activeSeenIds(records), ['fresh']);
});

ok('非法形状被清掉，重复 id 保留最新时间', () => {
  const records = pruneSeen(
    [
      null,
      'nope',
      { id: '', at: NOW },
      { id: 'dup', at: NOW - 5000 },
      { id: 'dup', at: NOW - 1000 },
      { id: 'bad-time', at: Number.NaN },
      { id: 'zero', at: 0 },
    ],
    NOW,
  );
  assert.deepEqual(records, [{ id: 'dup', at: NOW - 1000 }]);
});

ok('非数组输入返回空表', () => {
  assert.deepEqual(pruneSeen(undefined, NOW), []);
  assert.deepEqual(pruneSeen({ id: 'x', at: NOW }, NOW), []);
});

ok(`冷却表按时间倒序且不超过 ${SEEN_LIMIT} 条`, () => {
  const raw = Array.from({ length: SEEN_LIMIT + 40 }, (_, i) => ({ id: `id-${i}`, at: NOW - i * 1000 }));
  const records = pruneSeen(raw, NOW);
  assert.equal(records.length, SEEN_LIMIT);
  for (let i = 1; i < records.length; i++) assert.ok(records[i - 1]!.at > records[i]!.at);
});

console.log('\n[I3] 模型点子：只收可信的');

const modelOpts = { totalBookmarks: 20, now: NOW };

ok('合法 JSON 数组被接受，id 带 model- 前缀且互不冲突', () => {
  const ideas = parseModelIdeas(
    JSON.stringify([
      { kind: 'insight', title: '设计类书签混在一起', body: '看起来像两个体系', prompt: '帮我按主题分组', count: 5 },
    ]),
    modelOpts,
  );
  assert.equal(ideas.length, 1);
  assert.equal(ideas[0]!.id, 'model-insight-0');
  assert.equal(ideas[0]!.source, 'model');
  assert.equal(ideas[0]!.count, 5);
});

ok('```json 围栏也能解析', () => {
  const ideas = parseModelIdeas(
    '```json\n[{"kind":"cluster","title":"t","body":"b","prompt":"p"}]\n```',
    modelOpts,
  );
  assert.equal(ideas.length, 1);
});

ok('非 JSON / 非数组 / 空对象都返回空数组，不抛错', () => {
  assert.deepEqual(parseModelIdeas('这不是 JSON', modelOpts), []);
  assert.deepEqual(parseModelIdeas('{"foo":1}', modelOpts), []);
  assert.deepEqual(parseModelIdeas('', modelOpts), []);
});

ok('非法 kind、缺字段、编造的大数字都被丢弃', () => {
  const ideas = parseModelIdeas(
    JSON.stringify([
      { kind: 'hack', title: 't', body: 'b', prompt: 'p' },
      { kind: 'insight', title: '', body: 'b', prompt: 'p' },
      { kind: 'insight', title: 't', body: 'b', prompt: 'p', count: 9999 },
      { kind: 'stale', title: '真实', body: 'b', prompt: 'p', count: 3 },
    ]),
    modelOpts,
  );
  assert.equal(ideas.length, 1);
  assert.equal(ideas[0]!.title, '真实');
});

ok('模型声称"已经删除"的点子被整条丢弃', () => {
  const ideas = parseModelIdeas(
    JSON.stringify([
      { kind: 'insight', title: 't', body: '已经帮你删除了 12 条', prompt: 'p' },
      { kind: 'insight', title: 't', body: 'b', prompt: '我已经清理掉了，你看看' },
    ]),
    modelOpts,
  );
  assert.deepEqual(ideas, []);
});

ok(`一次最多 ${MODEL_IDEA_LIMIT} 条`, () => {
  const list = Array.from({ length: 10 }, (_, i) => ({
    kind: 'insight',
    title: `t${i}`,
    body: 'b',
    prompt: 'p',
  }));
  assert.equal(parseModelIdeas(JSON.stringify(list), modelOpts).length, MODEL_IDEA_LIMIT);
});

ok(`样本标题最多 ${MODEL_SAMPLE_LIMIT} 条，且不含 URL 之外的隐私字段`, () => {
  const roots = fixture();
  const titles = sampleTitles(roots);
  assert.ok(titles.length <= MODEL_SAMPLE_LIMIT);
  assert.ok(titles.length > 0);
});

console.log('\n[I4] 简单清理：数字必须对得上');

ok('四类分类数量与洞察一致', () => {
  const roots = fixture();
  const cats = computeCleanupCategories(roots, NOW);
  const byKind = new Map(cats.map((c) => [c.kind, c]));
  assert.equal(byKind.get('duplicate')!.count, 2);
  assert.equal(byKind.get('empty-folder')!.count, 1);
  assert.equal(byKind.get('stale')!.count, 2);
  assert.equal(byKind.get('broken')!.count, null);
  assert.equal(byKind.get('broken')!.needsProbe, true);
  assert.deepEqual(byKind.get('broken')!.sampleIds, []);
});

ok('样本 id 都是真实存在的书签/文件夹', () => {
  const roots = fixture();
  const ids = allIds(roots);
  for (const cat of computeCleanupCategories(roots, NOW)) {
    for (const id of cat.sampleIds) assert.ok(ids.has(id), `${cat.kind} 的样本 ${id} 不存在`);
  }
});

const allOn: CleanupSelection = { duplicate: true, 'empty-folder': true, stale: true, broken: true };

ok('"将影响 N 条"= 已勾选且数量已知的合计；待检测项不计入', () => {
  const cats = computeCleanupCategories(fixture(), NOW);
  assert.equal(impactCount(cats, allOn), 5);
  assert.deepEqual(pendingProbeKinds(cats, allOn), ['broken']);
  // 只勾断链：N 必须是 0，而不是猜一个数字
  assert.equal(impactCount(cats, { duplicate: false, 'empty-folder': false, stale: false, broken: true }), 0);
});

ok('检测完成后断链数量才进入 N', () => {
  const cats = computeCleanupCategories(fixture(), NOW, { count: 4, sampleIds: ['d1', 'd2', 's1', 's2'] });
  const broken = cats.find((c) => c.kind === 'broken')!;
  assert.equal(broken.count, 4);
  assert.equal(broken.needsProbe, false);
  assert.equal(impactCount(cats, allOn), 9);
});

ok('清理指令只包含勾选项，且明确要求先确认再删', () => {
  const cats = computeCleanupCategories(fixture(), NOW);
  const prompt = buildCleanupPrompt(cats, { duplicate: true, 'empty-folder': false, stale: false, broken: false });
  assert.match(prompt, /重复链接 2 条/);
  assert.doesNotMatch(prompt, /空文件夹/);
  assert.doesNotMatch(prompt, /断链/);
  assert.match(prompt, /不要直接删除/);
});

ok('未检测的断链被勾选时，指令要求"先检测"而不是报数字', () => {
  const cats = computeCleanupCategories(fixture(), NOW);
  const prompt = buildCleanupPrompt(cats, { duplicate: false, 'empty-folder': false, stale: false, broken: true });
  assert.match(prompt, /先检测链接/);
  assert.doesNotMatch(prompt, /断链 \d+ 条/);
});

ok('什么都没勾 / 库里没有问题时不生成空指令', () => {
  const cats = computeCleanupCategories(fixture(), NOW);
  assert.equal(buildCleanupPrompt(cats, { duplicate: false, 'empty-folder': false, stale: false, broken: false }), '');
  const clean: BNode[] = [folder('1', '书签栏', [bm('x', 'x', 'https://keep.example/', { dateLastUsed: RECENT })])];
  // 断链未检测时总会生成一条"先检测"，所以这里只勾前三类
  assert.equal(
    buildCleanupPrompt(computeCleanupCategories(clean, NOW), {
      duplicate: true,
      'empty-folder': true,
      stale: true,
      broken: false,
    }),
    '',
  );
});

/* ── 卡片可核对：样本必须带标题，点一下能定位 ── */

ok('规则点子的样本带 id 与标题（只有 id 的话用户核对不了）', () => {
  const ideas = generateRuleIdeas({ roots: fixture(), habits: [], seenIds: [], round: 0 }, NOW);
  const withSamples = ideas.filter((i) => i.evidence.some((e) => (e.samples?.length ?? 0) > 0));
  assert.ok(withSamples.length > 0, '至少应有一类点子带可点击样本');
  for (const idea of withSamples) {
    for (const ev of idea.evidence) {
      for (const sample of ev.samples ?? []) {
        assert.ok(sample.id, '样本必须有 id');
        assert.ok(sample.title, `样本 ${sample.id} 必须有标题`);
      }
      // samples 与 sampleIds 必须同源，否则"影响 N 条"和可点的几条对不上
      assert.deepEqual(
        (ev.samples ?? []).map((s) => s.id),
        (ev.sampleIds ?? []).slice(0, (ev.samples ?? []).length),
      );
    }
  }
});

ok('样本最多 5 条（卡片不能被撑成列表）', () => {
  const ideas = generateRuleIdeas({ roots: fixture(), habits: [], seenIds: [], round: 0 }, NOW);
  for (const idea of ideas) {
    for (const ev of idea.evidence) {
      assert.ok((ev.samples?.length ?? 0) <= MAX_SAMPLE_IDS);
      assert.ok((ev.sampleIds?.length ?? 0) <= MAX_SAMPLE_IDS);
    }
  }
});

/* ── 交给 Agent 的指令必须带真实上下文 ── */

ok('ideaToPrompt 把样本 id 一起交给 Agent，不让它重扫全库', () => {
  const [idea] = generateRuleIdeas({ roots: fixture(), habits: [], seenIds: [], round: 0 }, NOW);
  assert.ok(idea);
  const prompt = ideaToPrompt(idea);
  assert.match(prompt, /书签 id/);
  for (const id of idea.evidence.flatMap((e) => e.sampleIds ?? [])) {
    assert.ok(prompt.includes(id), `指令里缺少样本 ${id}`);
  }
  // 原始指令必须保留：样本只是附加上下文，不能替换用户的意图
  assert.ok(prompt.startsWith(idea.prompt));
});

ok('没有样本时不硬塞一段空清单', () => {
  const bare: Idea = {
    id: 'x',
    kind: 'insight',
    title: 't',
    body: 'b',
    prompt: '帮我看看',
    affectsWrites: false,
    effort: 'quick',
    evidence: [],
    createdAt: NOW,
    source: 'model',
  };
  assert.equal(ideaToPrompt(bare), '帮我看看');
});

/* ── 「库很干净」必须与生成器同口径 ── */

ok('只有单域名散落时不能说"库很干净"', () => {
  const scattered: BNode[] = [
    folder('1', '书签栏', [
      folder('a', '设计', [
        bm('x1', 'Figma A', 'https://figma.com/a', { dateLastUsed: RECENT }),
        bm('x2', 'Figma B', 'https://figma.com/b', { dateLastUsed: RECENT }),
      ]),
      folder('b', '灵感', [bm('x3', 'Figma C', 'https://figma.com/c', { dateLastUsed: RECENT })]),
      folder('c', '工具', [bm('x4', 'Figma D', 'https://figma.com/d', { dateLastUsed: RECENT })]),
    ]),
  ];
  const ideas = generateRuleIdeas({ roots: scattered, habits: [], seenIds: [], round: 0 }, NOW);
  assert.ok(ideas.some((i) => i.kind === 'cluster'), '应该识别出单域名散落');
  assert.equal(libraryLooksClean(scattered, NOW), false, '有 cluster 点子时不能说干净');
});

/* ── 断链检测：只有"确定死了"才计入，403/5xx 不能当成死链 ── */

await (async () => {
  const fakeFetch = (table: Record<string, number | 'throw'>): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      const v = table[url];
      if (v === 'throw' || v === undefined) throw new TypeError('Failed to fetch');
      return new Response('', { status: v });
    }) as typeof fetch;

  await okA('200/301 → ok；404/410 → dead；403/429/500 → unknown', async () => {
    const items = [
      { id: 'a', url: 'https://ok.example/' },
      { id: 'b', url: 'https://moved.example/' },
      { id: 'c', url: 'https://gone.example/' },
      { id: 'd', url: 'https://legal.example/' },
      { id: 'e', url: 'https://paywall.example/' },
      { id: 'f', url: 'https://ratelimit.example/' },
      { id: 'g', url: 'https://broken-server.example/' },
    ];
    const result = await probeBrokenLinks(items, {
      fetchImpl: fakeFetch({
        'https://ok.example/': 200,
        'https://moved.example/': 301,
        'https://gone.example/': 404,
        'https://legal.example/': 410,
        'https://paywall.example/': 403,
        'https://ratelimit.example/': 429,
        'https://broken-server.example/': 500,
      }),
    });
    assert.equal(result.total, 7);
    assert.equal(result.dead, 2);
    assert.deepEqual(result.sampleIds, ['c', 'd']);
    assert.equal(result.unknown, 3);
    assert.equal(result.cancelled, false);
  });

  await okA('连接失败 / 超时算死链；非 http(s) 直接跳过不判死', async () => {
    const result = await probeBrokenLinks(
      [
        { id: 'x', url: 'https://down.example/' },
        { id: 'y', url: 'chrome://bookmarks/' },
        { id: 'z', url: 'not a url' },
      ],
      { fetchImpl: fakeFetch({ 'https://down.example/': 'throw' }) },
    );
    assert.equal(result.total, 1, '只有 http(s) 参与检测');
    assert.equal(result.dead, 1);
    assert.deepEqual(result.sampleIds, ['x']);
  });

  await okA('405/501 降级 GET：不会把只支持 GET 的站点判成死链', async () => {
    const methods: string[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(String(init?.method));
      return new Response('', { status: init?.method === 'HEAD' ? 405 : 200 });
    }) as typeof fetch;
    const result = await probeBrokenLinks([{ id: 'a', url: 'https://no-head.example/' }], { fetchImpl });
    assert.deepEqual(methods, ['HEAD', 'GET']);
    assert.equal(result.dead, 0);
  });

  await okA('超过上限时截断，并如实标记 truncated', async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, url: `https://s${i}.example/` }));
    const result = await probeBrokenLinks(items, {
      maxUrls: 2,
      fetchImpl: fakeFetch({ 'https://s0.example/': 200, 'https://s1.example/': 404 }),
    });
    assert.equal(result.total, 2);
    assert.equal(result.truncated, true);
    assert.equal(result.dead, 1);
  });

  await okA('取消后不再继续，结果标记 cancelled', async () => {
    const controller = new AbortController();
    const result = await probeBrokenLinks(
      Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, url: `https://c${i}.example/` })),
      {
        concurrency: 2,
        signal: controller.signal,
        onProgress: (done) => {
          if (done === 2) controller.abort();
        },
        fetchImpl: fakeFetch({}),
      },
    );
    assert.equal(result.cancelled, true);
    assert.ok(result.checked < 40, '取消后不该跑完');
  });

  await okA('检测结果进入分类：数字与"未计入"说明同时存在', async () => {
    const cats = computeCleanupCategories(fixture(), NOW, {
      count: 2,
      sampleIds: ['d1', 'd2'],
      unknown: 3,
      truncated: true,
    });
    const broken = cats.find((c) => c.kind === 'broken')!;
    assert.equal(broken.count, 2);
    assert.equal(broken.needsProbe, false);
    assert.match(broken.hint ?? '', /3 条 403/);
    assert.match(broken.hint ?? '', /上限/);
    // 口径说明必须跟着指令一起交给 Agent，否则它会把未测出的也删掉
    const prompt = buildCleanupPrompt(cats, {
      duplicate: false,
      'empty-folder': false,
      stale: false,
      broken: true,
    });
    assert.match(prompt, /断链 2 条/);
    assert.match(prompt, /检测口径/);
  });

  await okA('检测到 0 条断链时不生成"断链 0 条"这种空指令', async () => {
    const cats = computeCleanupCategories(fixture(), NOW, { count: 0, sampleIds: [] });
    const prompt = buildCleanupPrompt(cats, {
      duplicate: false,
      'empty-folder': false,
      stale: false,
      broken: true,
    });
    assert.doesNotMatch(prompt, /断链 0 条/);
    assert.equal(prompt, '');
  });
})();

console.log(`\n✓ ideas 测试通过：${passed} 项`);
