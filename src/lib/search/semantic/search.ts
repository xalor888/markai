/**
 * ── 混合检索与融合排序 ──
 *
 * 两路分数：关键词（字面匹配）与向量相似度（本地关键词扩展哈希 或 远端语义 Embedding）。
 * 融合公式是刻意简单的线性加权，权重在这里导出、测试里断言——排序结果必须能被解释：
 * 「为什么这条在前」要么是字面更像，要么是向量/同义扩展更近。
 *
 * 硬规则：标题完全相等 / 前缀永远排在纯扩展/语义命中之前。用户搜一个确切的名字时，
 * 不该被一条"相关"的东西挤下去。
 */

import { scoreItem, SCORE } from '@/lib/command/search';
import type { SemanticHit, SemanticSearchOptions } from '@/lib/features/semantic';
import { cosine, tokenize, tokenWeightsOfTokens, buildVector, tokenizeUrl } from './local-embed';
import type { IndexEntry } from './index';

/**
 * 检索模式：明确区分本地「关键词扩展」与远端「语义搜索」。
 *
 * 本地特征哈希 + 同义词表不理解语义，绝不能在 UI 上伪装成「语义相近」。
 */
export type SearchEngineMode = 'keyword-expansion' | 'remote-semantic';

let activeSearchMode: SearchEngineMode = 'keyword-expansion';

export function setActiveSearchMode(mode: SearchEngineMode): void {
  activeSearchMode = mode;
}

export function getActiveSearchMode(): SearchEngineMode {
  return activeSearchMode;
}

/** 融合权重：关键词略高，保证字面命中不被同义扩展稀释 */
export const KEYWORD_WEIGHT = 0.6;
export const SEMANTIC_WEIGHT = 0.4;

/** 同义扩展的额外加分上限：只加分、不替代原查询 */
export const EXPANSION_BONUS = 0.12;

/** 纯语义命中的余弦下限：低于它视为噪音，不进入结果 */
export const MIN_SEMANTIC_SCORE = 0.08;

/**
 * 轻量同义词表（供本地「关键词扩展」使用）。
 *
 * 覆盖高频技术与日常生活/工作分类的常见同义与近义说法（例如「做饭 ↔ 菜谱」、
 * 「简历 ↔ 求职/面试」、「机票 ↔ 旅行/出行」）。它不是真正的语义模型，只作为
 * 离线关键词扩展与远端 Embedding 失败时的兜底；每个词组刻意保持收敛、可解释、可测。
 */
const BASE_SYNONYMS: Record<string, string[]> = {
  代码: ['编程', '开发', 'code', 'coding', 'programming', 'github', 'gitlab', '仓库', 'repository'],
  编程: ['代码', '开发', 'code', 'coding', 'programming', 'developer'],
  开发: ['编程', '代码', 'developer', 'development', 'dev'],
  设计: ['ui', 'ux', 'design', '界面', '视觉', '交互'],
  ui: ['设计', '界面', 'design', '交互', 'ux'],
  界面: ['ui', 'ux', '设计', 'design'],
  文档: ['doc', 'docs', 'documentation', '手册', '教程', 'wiki'],
  教程: ['tutorial', '指南', 'guide', '文档', 'howto', '课程'],
  博客: ['blog', '文章', 'post', '专栏'],
  视频: ['video', 'youtube', 'bilibili', '影视'],
  工具: ['tool', 'tools', '软件', '应用', 'utility'],
  框架: ['framework', 'react', 'vue', 'svelte', 'angular', '前端'],
  前端: ['frontend', 'react', 'vue', 'css', 'html', 'javascript', 'typescript', '框架'],
  后端: ['backend', 'server', 'api', '数据库', 'database'],
  数据库: ['database', 'sql', 'mysql', 'postgres', 'redis', 'mongo'],
  人工智能: ['ai', 'llm', '模型', 'model', '机器学习', 'machine learning', 'gpt'],
  ai: ['人工智能', 'llm', '模型', 'machine learning', 'gpt', '大模型'],
  机器学习: ['ml', 'machine learning', 'ai', '模型', '深度学习'],
  新闻: ['news', '资讯', '报道', '日报'],
  购物: ['shop', 'shopping', '商城', '电商', '商品'],
  学习: ['learn', 'learning', '课程', 'course', '教程', 'study'],
  课程: ['course', '教程', 'tutorial', '学习', 'lesson'],
  组件: ['component', '组件库', 'ui', 'design system'],
  图标: ['icon', 'icons', 'svg', '图标库'],
  字体: ['font', 'fonts', 'typography', '字型'],
  图片: ['image', 'photo', '图片素材', '素材', 'picture'],
  素材: ['asset', '资源', 'resource', '素材库'],
  搜索: ['search', '检索', '查询', 'query'],
  笔记: ['note', 'notes', 'notion', 'obsidian', '记录'],
  效率: ['productivity', 'workflow', '效率工具'],
  阅读: ['read', 'reading', '文章', '书', 'book'],
  书签: ['bookmark', '收藏', '收藏夹'],
  管理: ['manage', 'management', '组织', 'organize'],
  整理: ['organize', '分类', '归类', 'cleanup', '整理工具'],
  音乐: ['music', 'audio', '歌', 'spotify'],
  电影: ['movie', 'film', '影视', '豆瓣'],
  游戏: ['game', 'gaming', 'steam', '游戏'],
  云: ['cloud', 'aws', 'azure', 'gcp', '阿里云'],
  部署: ['deploy', 'deployment', 'ci', 'cd', 'docker', '发布'],
  容器: ['docker', 'kubernetes', 'k8s', 'container'],
  安全: ['security', '漏洞', 'vulnerability', '安全工具'],
  测试: ['test', 'testing', 'qa', '单测'],
  性能: ['performance', '优化', 'optimize', 'benchmark'],
  优化: ['optimize', 'performance', '改进', '提升'],
};

/**
 * 双向同义/近义词组：组内任意词都能扩展到同组其它高频词。
 * 中文词优先用 2 字核心词，确保与分词器的 2-gram 精确对齐。
 */
const SYNONYM_GROUPS: string[][] = [
  // 下厨 / 菜谱 / 美食
  ['做饭', '做菜', '下厨', '烹饪', '菜谱', '食谱', '厨房', '烘焙', '美食', '料理', 'recipe', 'cooking'],
  // 简历 / 求职 / 面试
  ['简历', '求职', '面试', '招聘', '内推', '找工作', '跳槽', '职业', 'resume', 'career', 'interview', 'job'],
  // 机票 / 旅行 / 出行
  ['机票', '航班', '旅行', '旅游', '出行', '酒店', '民宿', '攻略', '景点', '行程', 'travel', 'flight', 'hotel'],
  // 理财 / 投资 / 基金
  ['理财', '投资', '基金', '股票', '炒股', '财经', '资产', '证券', '定投', 'finance', 'invest', 'fund'],
  // 英语 / 外语 / 词典
  ['英语', '英文', '外语', '词典', '翻译', '单词', '词汇', '听力', '口语', '雅思', '托福', 'english', 'dictionary'],
  // 修图 / 照片编辑 / 滤镜
  ['修图', '抠图', 'p图', '照片', '滤镜', '调色', '美图', 'photoshop', 'photopea', 'photo'],
  // 论文 / 学术 / 科研
  ['论文', '学术', '科研', '文献', '期刊', '预印本', '知网', 'arxiv', 'scholar', 'paper'],
  // 租房 / 买房 / 房产
  ['租房', '买房', '房产', '住宅', '公寓', '小区', '楼盘', '租住', '链家', '贝壳', 'housing', 'rent'],
  // 减肥 / 健身 / 运动
  ['减肥', '减脂', '健身', '运动', '锻炼', '有氧', '跑步', '瑜伽', 'keep', 'fitness', 'workout'],
  // 社保 / 五险一金 / 医保 / 税务
  ['社保', '医保', '五险', '一金', '公积金', '养老', '报税', '个税', '税务', '政务', '12333'],
  // 看剧 / 影视 / 追剧
  ['看剧', '追剧', '剧集', '影视', '电影', '影评', '榜单', '豆瓣', 'drama', 'movie'],
  // PPT / 演示文稿 / 幻灯片
  ['ppt', '幻灯', '幻灯片', '演示', '文稿', 'slide', 'slidev', 'keynote', 'powerpoint'],
];

function buildSynonyms(): Record<string, string[]> {
  const map = new Map<string, Set<string>>();
  const add = (key: string, values: string[]) => {
    const k = key.toLowerCase();
    const set = map.get(k) ?? new Set<string>();
    for (const v of values) {
      const nv = v.toLowerCase();
      if (nv && nv !== k) set.add(nv);
    }
    map.set(k, set);
  };
  for (const [k, vals] of Object.entries(BASE_SYNONYMS)) add(k, vals);
  for (const group of SYNONYM_GROUPS) {
    for (const term of group) add(term, group);
  }
  const out: Record<string, string[]> = {};
  for (const [k, set] of map) out[k] = [...set];
  return out;
}

export const SYNONYMS: Record<string, string[]> = buildSynonyms();

/** 同义扩展结果：used 为空时调用方走原查询 */
export interface QueryExpansion {
  tokens: string[];
  /** 去重后的扩展词（不含原查询 token） */
  expanded: string[];
}

function normalizeTitle(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 查询扩展。
 *
 * 同时按 token 与"整串包含"两种方式查表：中文分词会把「代码托管」切成
 * 代码/码托/托管，能命中"代码"；英文短语「machine learning」则要靠整串包含。
 */
export function expandQuery(query: string): QueryExpansion {
  const tokens = tokenize(query);
  const normalized = normalizeTitle(query);
  const padded = ` ${normalized} `;
  const out = new Set<string>();
  for (const token of tokens) {
    for (const synonym of SYNONYMS[token] ?? []) out.add(synonym.toLowerCase());
  }
  for (const [key, values] of Object.entries(SYNONYMS)) {
    /*
     * 中文按"整串包含"查表；纯 ASCII 的键必须按词边界匹配——
     * 否则 "build" 里的 "ui"、"mail" 里的 "ai" 都会触发无关扩展。
     */
    const ascii = /^[\x20-\x7e]+$/.test(key);
    if (ascii ? !padded.includes(` ${key} `) : !normalized.includes(key)) continue;
    for (const synonym of values) out.add(synonym.toLowerCase());
  }
  for (const token of tokens) out.delete(token);
  return { tokens, expanded: [...out].sort((a, b) => a.localeCompare(b, 'en')) };
}

/** 查询向量 = 原查询（权重 1）+ 扩展词（权重 0.5），再归一化 */
export function buildQueryVector(query: string): number[] {
  const { tokens, expanded } = expandQuery(query);
  const weights = tokenWeightsOfTokens(tokens, 1);
  for (const [token, weight] of tokenWeightsOfTokens(expanded, 0.5)) {
    weights.set(token, (weights.get(token) ?? 0) + weight);
  }
  return buildVector(weights);
}

function reasonOf(keywordScore: number): SemanticHit['reason'] {
  if (keywordScore >= SCORE.exact) return 'exact';
  if (keywordScore >= SCORE.prefix) return 'prefix';
  if (keywordScore >= SCORE.contains) return 'contains';
  if (keywordScore >= SCORE.subtitle) return 'subtitle';
  if (keywordScore > 0) return 'fuzzy';
  return 'semantic';
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

export interface FuseOptions extends SemanticSearchOptions {
  /** 远端索引的查询向量（由调用方异步请求）；为空时按本地关键词扩展规则现算 */
  queryVector?: number[];
  /**
   * 纯扩展/语义命中是否必须至少有一个共同 token（含同义扩展）。
   *
   * 本地特征哈希在 384 维下偶发碰撞会给无关条目 0.2 左右的余弦，
   * 只靠阈值挡不住。要求一个词汇锚点后，"前端框架 → React"仍能命中
   * （扩展词 react），而"前端框架 → 哔哩哔哩"这种纯碰撞会被丢掉。
   * 远端语义向量没有碰撞问题，调用方传 false。
   */
  requireLexicalAnchor?: boolean;
  /**
   * 远端查询超时/失败时的本地兜底开关。
   * 当索引里存的是远端高维向量（维度与本地 384 不一致）时，用条目的
   * 离线 `tokens` 实时生成本地哈希向量参与打分，确保降级后同义扩展仍有效。
   */
  localFallback?: boolean;
}

/**
 * 融合排序（纯函数）。
 *
 * tier 决定"字面优先级"，final 决定同 tier 内的顺序：
 *  3 = 标题完全相等；2 = 标题前缀；1 = 有字面命中；0 = 纯语义命中。
 * 这样一条语义分再高的条目，也压不过一条标题精确相等的条目。
 */
export function fuseSearch(
  entries: Iterable<IndexEntry>,
  query: string,
  opts: FuseOptions = {},
): SemanticHit[] {
  const q = query.trim();
  if (!q) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 40, 200));
  const { tokens, expanded } = expandQuery(q);
  const queryVector = opts.queryVector ?? buildQueryVector(q);
  const qNorm = normalizeTitle(q);
  const expandedSet = new Set(expanded);
  // 单字 CJK token 太容易偶然重叠，不作为"词汇锚点"
  const anchorSet = new Set(
    [...tokens, ...expanded].filter((token) => token.length >= 2 || /^[a-z0-9]{2,}$/.test(token)),
  );

  interface Scored {
    entry: IndexEntry;
    final: number;
    tier: number;
    reason: SemanticHit['reason'];
  }
  const scored: Scored[] = [];

  for (const entry of entries) {
    if (opts.folderId && !entry.ancestors.includes(opts.folderId)) continue;

    const host = tokenizeUrl(entry.url).host.join(' ');
    const keywordRaw = scoreItem(
      { id: entry.id, kind: 'bookmark', title: entry.title, subtitle: `${entry.path} ${host}` },
      q,
    );
    let keyword = Math.min(1, keywordRaw / SCORE.exact);

    // 同义扩展：只统计索引条目里真实存在的扩展词，按覆盖率给一次小额加分
    if (expandedSet.size > 0) {
      let matched = 0;
      for (const token of entry.tokens) if (expandedSet.has(token)) matched++;
      keyword = Math.min(1, keyword + (matched / expandedSet.size) * EXPANSION_BONUS);
    }

    const titleNorm = normalizeTitle(entry.title);
    const exact = qNorm.length > 0 && titleNorm === qNorm;
    const prefix = !exact && qNorm.length > 0 && titleNorm.startsWith(qNorm);
    let entryVector = !entry.degraded ? entry.vector : null;
    if (
      opts.localFallback &&
      (!entryVector || entryVector.length !== queryVector.length) &&
      entry.tokens.length > 0
    ) {
      entryVector = buildVector(tokenWeightsOfTokens(entry.tokens));
    }
    const semantic =
      entryVector && entryVector.length === queryVector.length
        ? clamp01(cosine(entryVector, queryVector))
        : 0;

    const tier = exact ? 3 : prefix ? 2 : keywordRaw > 0 ? 1 : 0;
    if (tier === 0 && semantic < MIN_SEMANTIC_SCORE) continue;
    if (tier === 0 && opts.requireLexicalAnchor !== false) {
      let anchored = false;
      for (const token of entry.tokens) {
        if (anchorSet.has(token)) {
          anchored = true;
          break;
        }
      }
      if (!anchored) continue;
    }

    const final = keyword * KEYWORD_WEIGHT + semantic * SEMANTIC_WEIGHT;
    scored.push({
      entry,
      final: Math.round(final * 10000) / 10000,
      tier,
      reason: tier === 0 ? 'semantic' : reasonOf(keywordRaw),
    });
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    if (a.final !== b.final) return b.final - a.final;
    // 同分稳定：标题 → id，绝不依赖输入顺序或随机数
    const byTitle = a.entry.title.localeCompare(b.entry.title, 'zh-CN');
    if (byTitle !== 0) return byTitle;
    return a.entry.id.localeCompare(b.entry.id, 'en', { numeric: true });
  });

  return scored.slice(0, limit).map((item) => ({
    id: item.entry.id,
    title: item.entry.title,
    url: item.entry.url,
    path: item.entry.path,
    score: item.final,
    reason: item.reason,
  }));
}

/** 给 UI 的中文原因标签（命令面板副标题、顶栏补充共用；本地模式如实标「关键词扩展」） */
export function reasonLabel(
  reason: SemanticHit['reason'],
  mode: SearchEngineMode = activeSearchMode,
): string {
  switch (reason) {
    case 'exact':
      return '标题完全相同';
    case 'prefix':
      return '标题以它开头';
    case 'contains':
      return '标题包含';
    case 'subtitle':
      return '路径/域名包含';
    case 'fuzzy':
      return '模糊匹配';
    case 'semantic':
      return mode === 'remote-semantic' ? '语义相近' : '关键词扩展';
  }
}
