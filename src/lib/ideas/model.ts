/**
 * ── 点子模型增强（可选） ──
 *
 * 规则层能发现"数得出来"的问题；模型能发现"感觉不对"的问题
 * （"你的设计书签和前端书签混在一起了"）。但模型也会编数字，所以：
 *
 *  · 只发**聚合统计 + 最多 30 条样本标题**，不发完整 URL 列表——
 *    既不把用户全库喂出去，也让模型没法逐条复述来假装"精确"；
 *  · 输出必须是严格 JSON，解析失败**整轮丢弃**，不猜、不修补；
 *  · 解析成功后还要再过滤：kind 必须在枚举内、count 不能超过真实书签数、
 *    prompt 不能承诺删除以外的写操作（防止模型说"我帮你删了"）；
 *  · 任何失败都只返回空数组，不弹错误——点子面板会继续显示规则点子。
 */
import type { AIConfig } from '@/lib/ai/types';
import type { Idea, IdeaInput, IdeaKind } from '@/lib/features/ideas';
import { chatCompletion } from '@/lib/ai/client';
import { buildLibraryProfile, generateRuleIdeas } from './rules';

/** 发给模型的样本标题上限：再多就是变相把库发出去 */
export const MODEL_SAMPLE_LIMIT = 30;
/** 模型点子一次最多返回几条：面板是"提几个能做的事"，不是报表 */
export const MODEL_IDEA_LIMIT = 3;

const ALLOWED_KINDS: readonly IdeaKind[] = [
  'stale',
  'duplicate',
  'empty-folder',
  'cluster',
  'deep',
  'crowded',
  'broken',
  'unfiled',
  'insight',
];

/** 模型输出里允许出现的写操作；删除必须由用户确认，模型不得声称已执行 */
const FORBIDDEN_PROMPT_PATTERNS = [
  /已经?(帮你|为你)?(删除|清理掉|移除)了/,
  /已删除/,
  /删除完成/,
  /我(已经|已)(删|清空)/,
];

interface ModelIdeaRaw {
  kind?: unknown;
  title?: unknown;
  body?: unknown;
  prompt?: unknown;
  count?: unknown;
}

/**
 * 校验并清洗模型返回的一条点子。
 *
 * 返回 `null` 表示这条不可用——**静默丢弃**，不要把坏数据修成"差不多能用"，
 * 那会让用户看到一条依据是编的、但看起来很像真的建议。
 */
export function sanitizeModelIdea(
  raw: unknown,
  index: number,
  opts: { totalBookmarks: number; now: number },
): Idea | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as ModelIdeaRaw;
  const kind = typeof item.kind === 'string' ? (item.kind as IdeaKind) : null;
  if (!kind || !ALLOWED_KINDS.includes(kind)) return null;
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const body = typeof item.body === 'string' ? item.body.trim() : '';
  const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
  if (!title || !body || !prompt) return null;
  if (FORBIDDEN_PROMPT_PATTERNS.some((p) => p.test(prompt) || p.test(body))) return null;

  let count: number | undefined;
  if (typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0) {
    // 模型最爱把数字说大：超过真实书签数一律视为编造，丢弃整条
    if (item.count > opts.totalBookmarks) return null;
    count = Math.floor(item.count);
  }

  return {
    // 加 model- 前缀 + 序号：与规则点子 id 不冲突，冷却表也不会互相覆盖
    id: `model-${kind}-${index}`,
    kind,
    title: title.slice(0, 80),
    body: body.slice(0, 400),
    prompt: prompt.slice(0, 600),
    ...(count !== undefined ? { count } : {}),
    affectsWrites: true,
    effort: 'medium',
    evidence: [{ text: '基于书签库的整体观察（模型生成，建议先核对）' }],
    createdAt: opts.now,
    source: 'model',
  };
}

/** 把模型返回的文本解析成点子数组；任何异常都返回空数组 */
export function parseModelIdeas(
  text: string,
  opts: { totalBookmarks: number; now: number },
): Idea[] {
  let parsed: unknown;
  try {
    // 容忍 ```json 围栏：很多模型即使被要求"只输出 JSON"也会加围栏
    const cleaned = text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { ideas?: unknown }).ideas)
      ? (parsed as { ideas: unknown[] }).ideas
      : [];
  const out: Idea[] = [];
  for (const [i, raw] of list.entries()) {
    if (out.length >= MODEL_IDEA_LIMIT) break;
    const idea = sanitizeModelIdea(raw, i, opts);
    if (idea) out.push(idea);
  }
  return out;
}

/** 从树里取"最值得看"的样本标题：优先根级与深层，最多 MODEL_SAMPLE_LIMIT 条 */
export function sampleTitles(roots: chrome.bookmarks.BookmarkTreeNode[], limit = MODEL_SAMPLE_LIMIT): string[] {
  const titles: string[] = [];
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const node of nodes) {
      if (titles.length >= limit) return;
      if (node.url) titles.push(node.title || node.url);
      else if (node.children) walk(node.children);
    }
  };
  walk(roots);
  return titles.slice(0, limit);
}

function countAll(roots: chrome.bookmarks.BookmarkTreeNode[]): number {
  let n = 0;
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const node of nodes) {
      if (node.url) n++;
      else if (node.children) walk(node.children);
    }
  };
  walk(roots);
  return n;
}

/**
 * 生成"模型增强"的点子。没有配置 / 请求失败 / 解析失败都返回空数组。
 *
 * 调用方拿到空数组就当"这一轮没有模型点子"，继续用规则点子，不提示错误。
 */
export async function generateModelIdeas(
  input: IdeaInput,
  config: AIConfig | null,
  signal: AbortSignal,
  now: number = Date.now(),
): Promise<Idea[]> {
  if (!config?.apiKey || !config.baseUrl || !config.model) return [];
  const total = countAll(input.roots);
  if (total === 0) return [];

  const ruleIdeas = generateRuleIdeas(input, now);
  const ruleSummary = ruleIdeas.map((i) => `- ${i.title}`).join('\n') || '（规则层没有发现问题）';
  const titles = sampleTitles(input.roots);
  const habits = input.habits.slice(0, 5).join('\n') || '（无）';
  const profile = buildLibraryProfile(input.roots, now);

  /*
   * 给模型的是一份**可核对的画像**，不是"你自己去数"。
   *
   * 早先只给了总数 + 30 条标题 + 规则结论，模型只能说"看起来你收藏了很多设计类内容"——
   * 正确的废话。把文件夹容量、域名分布、库有多久没动过一起给它，
   * 它才能说出"你的设计夹 180 条快装不下、而且最近 60 天没加过东西"这种
   * 只有真的观察过这个库才说得出的建议。所有数字都来自本地统计，模型编不了。
   */
  const topFolders =
    profile.topFolders.map((f) => `${f.title}（${f.count} 条）`).join('、') || '（无）';
  const topDomains =
    profile.topDomains.map((d) => `${d.host}（${d.count} 条）`).join('、') || '（无）';
  const dormancy =
    profile.daysSinceAdded === null
      ? '没有可用的收藏时间'
      : profile.daysSinceAdded >= 45
        ? `最近 ${profile.daysSinceAdded} 天没有新增书签`
        : `最近 7 天新增 ${profile.added7d} 条`;

  const prompt = [
    '你是这个人的书签管家，长期替他照看这个库。根据下面的**真实统计**，提出最多 3 条具体的整理建议。',
    '',
    '要求：',
    '1. 每条建议必须指向具体的东西（哪个文件夹、哪类书签），不要写"建议定期整理"这种正确的废话；',
    '2. count 只能引用下面给出的数字，不许自己估；',
    '3. 不要重复「规则层已发现」里已经说过的内容——那几条用户已经看到了；',
    '4. 优先提"这个人自己的习惯"相关的：他的主力站点、他最满的文件夹、他多久没动过库。',
    '',
    '── 库的画像 ──',
    `书签 ${profile.total} 条，文件夹 ${profile.folders} 个，空文件夹 ${profile.emptyFolders} 个`,
    `重复多出 ${profile.duplicateExtra} 条，一年以上没打开 ${profile.staleCount} 条`,
    `藏在 4 层以下 ${profile.deepCount} 条，直接躺在根下 ${profile.unfiledCount} 条`,
    `最满的文件夹：${topFolders}`,
    `收藏最多的站点：${topDomains}`,
    `活跃度：${dormancy}`,
    '',
    `── 规则层已发现（不要重复）──\n${ruleSummary}`,
    `── 用户写下的习惯 ──\n${habits}`,
    `── 样本标题（最多 ${MODEL_SAMPLE_LIMIT} 条，只用于判断主题，不要逐条复述）──\n${titles.map((t) => `- ${t}`).join('\n')}`,
    '',
    '只输出 JSON 数组，每项字段：kind（stale/duplicate/empty-folder/cluster/deep/crowded/broken/unfiled/insight）、',
    'title、body、prompt、count（可选，必须来自上面的数字）。不要输出解释文字。',
  ].join('\n');

  try {
    const turn = await chatCompletion(
      config,
      [{ role: 'user', content: prompt }],
      [],
      signal,
      { onText: () => {}, onToolCall: () => {} },
    );
    return parseModelIdeas(turn.content, { totalBookmarks: total, now });
  } catch {
    return [];
  }
}
