/** ── Agent 工具执行器（仅在 background Service Worker 内运行） ── */

import { z } from 'zod';
import { uid, formatIsoDate } from '../format';
import type { DeletionProposal } from './types';
import { CONFIG_STORAGE_KEY } from '@/stores/configStore';
import { jCreate, jMove, jRemove, jUpdate, recordMoveBatch } from '@/lib/undo/mutations';
import { buildDuplicateGroups, normalizeUrl, pickDuplicateKeeper, type DupeNode } from './dedupe';
import { ensureOrderCheckpoint } from '@/lib/undo/recorder';
import { addMemoryItem, deleteMemoryItem, getMemories, searchMemories } from './memory';
import { registrableDomain } from '@/lib/bookmarks/domain';
import { rememberBatchOrigins, stageBatch } from '@/lib/ai/organize-staging';
import { resolveConfig } from '@/lib/providers';
import { buildEntriesFromRoots } from '@/lib/search/semantic/index';
import { fuseSearch } from '@/lib/search/semantic/search';
import { createIdleGuard } from './idle-guard';

/** 工具执行结果 */
export interface ToolOutput {
  result: string; // 回填给 AI 的文本（JSON）
  deletions?: DeletionProposal[]; // 仅 propose_deletions 携带
}

/** 浏览器根文件夹 id（不可删除/移动） */
const ROOT_IDS = new Set<string>();

/** 初始化根文件夹集合（幂等） */
/**
 * 取消检查：抛出去交给 executeTool 的 catch。
 *
 * 为什么每个长工具都要自己检查：`executeTool` 的 signal 只是**传下去**，
 * 真正能停下来的是工具内部循环里的检查点。没有检查点的工具会一路跑完——
 * 用户点「取消」、界面已显示取消，CPU 和网络还在烧。
 */
function makeAbortCheck(signal?: AbortSignal): (progress?: string) => void {
  /*
   * 取消时必须**带上已经做了多少**。
   *
   * 只报「已取消」的话，用户看到的是"什么都没发生"——而界面上书签树可能已经变了：
   * 批量移动 3000 条移到一半、批量删除 2000 条删到一半，都只回一句「已取消」。
   * 用户不知道要撤销、也不知道该不该撤销。
   *
   * 调用方把进度描述传进来（`已移动 1200/3000 条`），错误信息就带上了。
   */
  return (progress?: string) => {
    if (signal?.aborted) throw new Error(progress ? `已取消（${progress}）` : '已取消');
  };
}

export async function ensureRoots(): Promise<void> {
  if (ROOT_IDS.size > 0) return;
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];
  for (const child of root?.children ?? []) ROOT_IDS.add(child.id);
}

export function isRoot(id: string): boolean {
  return id === '0' || ROOT_IDS.has(id);
}

/** 解析书签完整路径，例如"书签栏 > 技术 > AI" */
async function resolvePath(id: string): Promise<string> {
  const parts: string[] = [];
  let cur = id;
  let depth = 0;
  while (depth++ < 32) {
    const nodes: chrome.bookmarks.BookmarkTreeNode[] = await chrome.bookmarks.get(cur).catch(() => []);
    const node = nodes[0];
    if (!node) break;
    // 元根（id '0'，无 parentId）不纳入路径，否则每个路径都以「(未命名)」开头
    if (!node.parentId) break;
    parts.unshift(node.title || '(未命名)');
    cur = node.parentId;
  }
  return parts.join(' > ') || '(未知路径)';
}

/**
 * 批量解析路径：一次 getTree 建立 id → {title, parentId} 索引，
 * 避免逐条 get（list/search 场景下可省数百次 API 调用）。
 */
async function resolvePaths(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const tree = await chrome.bookmarks.getTree();
  const index = new Map<string, { title: string; parentId?: string }>();
  const root = tree[0];
  if (root) index.set(root.id, { title: '(根)', parentId: undefined });
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const n of nodes) {
      index.set(n.id, { title: n.title, parentId: n.parentId });
      if (n.children) walk(n.children);
    }
  };
  walk(root?.children ?? []);

  const out = new Map<string, string>();
  for (const id of ids) {
    const parts: string[] = [];
    let cur = id;
    let depth = 0;
    while (cur && depth++ < 64) {
      const node = index.get(cur);
      if (!node) break;
      // 元根（无 parentId）不纳入路径，避免路径以「(根)」开头
      if (!node.parentId) break;
      parts.unshift(node.title || '(未命名)');
      cur = node.parentId;
    }
    out.set(id, parts.join(' > ') || '(未知路径)');
  }
  return out;
}

/**
 * 一次工具调用携带的上下文。
 *
 * 为什么需要它：`create_folder` / `create_bookmark` 的 `parentId` 是可选参数，
 * 模型省略时过去一律落到**书签栏根**。对「收藏当前页」这类场景这是对的默认，
 * 但对「整理某个文件夹」是灾难——用户让 Agent 整理「软件工具」，
 * 它会把这批新子分类全部建到书签栏下，把原本整齐的库拆成一片。
 * 所以把「用户此刻正在看哪个文件夹」当成兜底父级传进来：
 * 模型忘了写 parentId 时，至少落在用户眼前那个文件夹里。
 */
export interface ToolContext {
  /** 本轮对话聚焦的文件夹 id（用户选中/正在查看的那个） */
  focusFolderId?: string;
  /**
   * 调用方是否来自外部接口（MCP / CLI / Skills）。
   *
   * 为什么要单列：`deleteMode: 'auto'` 是用户对自己在聊天里的 Agent 授权的，
   * 不等于授权任何本机进程。外部调用必须**永远**只提议、不执行删除，
   * 否则"删除永远需要你确认"就成了一句空话——而它正是这套接口的安全前提。
   */
  external?: boolean;
}

/** 未指定父级时的兜底顺序：本轮聚焦文件夹 → 书签栏根 */
export async function assertFolder(parentId?: string, focusFolderId?: string): Promise<string> {
  if (parentId) {
    const nodes = await chrome.bookmarks.get(parentId).catch(() => []);
    const node = nodes[0];
    if (!node) throw new Error(`父文件夹不存在（id: ${parentId}）`);
    if (node.url) throw new Error(`目标 ${parentId} 不是文件夹，无法作为父级`);
    return parentId;
  }
  /*
   * 未指定 parentId：优先落在本轮聚焦的文件夹。
   *
   * 聚焦文件夹可能已经被删（另一窗口删掉、或上一轮清空）：此时不能报错——
   * 模型并没有指定父级，报错只会让它重试同一个动作。静默回落到书签栏，
   * 由 create_* 的返回值把真实落点写进 path，模型和用户都能看到。
   */
  if (focusFolderId) {
    const nodes = await chrome.bookmarks.get(focusFolderId).catch(() => []);
    const node = nodes[0];
    if (node && !node.url) return focusFolderId;
  }
  const tree = await chrome.bookmarks.getTree();
  const bar = tree[0]?.children?.find((c) => c.id === '1') ?? tree[0]?.children?.[0];
  if (!bar) throw new Error('无法定位书签栏');
  return bar.id;
}

/** 校验不会造成循环嵌套（目标不能是自身或自身的子孙） */
export async function assertNoCycle(bookmarkId: string, parentId: string): Promise<void> {
  let cur: string | undefined = parentId;
  let depth = 0;
  while (cur && depth++ < 64) {
    if (cur === bookmarkId) throw new Error('目标文件夹是自身或自身的子文件夹，会造成循环嵌套');
    const nodes: chrome.bookmarks.BookmarkTreeNode[] = await chrome.bookmarks.get(cur).catch(() => []);
    cur = nodes[0]?.parentId;
  }
}

type TreeTally = { bookmarks: number; folders: number };
type RootSummary = TreeTally & { id: string; title: string; directBookmarks: number; directFolders: number };

/**
 * 递归统计一棵子树，并把每个节点的统计放进 out（后序，一次遍历）。
 *
 * 书签库有多个根，且书签常被放在“分类/分类/子类”下面。只看某一层的
 * children.length 会把 142 条书签的「AI 工具」显示成 10，模型就会误判
 * 书签都散在根层，进而造出同名分类。这里给的是**递归书签数**。
 */
function tallyTree(node: chrome.bookmarks.BookmarkTreeNode, out: Map<string, TreeTally>): TreeTally {
  if (node.url) return { bookmarks: 1, folders: 0 };
  let bookmarks = 0;
  let folders = 1;
  for (const child of node.children ?? []) {
    const t = tallyTree(child, out);
    bookmarks += t.bookmarks;
    folders += t.folders;
  }
  const tally = { bookmarks, folders };
  out.set(node.id, tally);
  return tally;
}

function summarizeRoots(tree: chrome.bookmarks.BookmarkTreeNode[]): {
  roots: RootSummary[];
  tallies: Map<string, TreeTally>;
} {
  const tallies = new Map<string, TreeTally>();
  const roots = (tree[0]?.children ?? []).map((root) => {
    const tally = tallyTree(root, tallies);
    const direct = root.children ?? [];
    return {
      id: root.id,
      title: root.title || root.id,
      bookmarks: tally.bookmarks,
      // 根自己不算“文件夹”，报给模型的是根内部的分类数
      folders: Math.max(0, tally.folders - 1),
      directBookmarks: direct.filter((n) => n.url).length,
      directFolders: direct.filter((n) => !n.url).length,
    };
  });
  return { roots, tallies };
}

function serializeBookmark(n: chrome.bookmarks.BookmarkTreeNode): Record<string, unknown> {
  /*
   * 只发模型真正会用的字段。
   *
   * 旧版每条带 dateLastUsed / dateGroupModified，再给每条拼一份完整 path：
   * 1000 条的文件夹光这两项就多出 6 万字符（约 1.5 万 token），而模型整理时
   * 只需要 id / 标题 / URL / 是否文件夹 / 收藏时间。路径在列表顶部给一次就够；
   * 搜索结果跨文件夹，才在调用处补 path。
   */
  return {
    id: n.id,
    title: n.title,
    url: n.url,
    folder: !n.url,
    ...(n.dateAdded ? { dateAdded: n.dateAdded } : {}),
  };
}

/** ── 工具实现 ── */

/** 工具默认返回条数：固定 2000（list/search 未显式传 limit 时的上限，用户无需配置） */
async function getToolLimit(): Promise<number> {
  return 2000;
}

const listBookmarksSchema = z.object({
  parentId: z.string().optional(),
  // 路径定位（如"书签栏 > 技术"），与 parentId 二选一，优先用路径
  folderPath: z.string().optional(),
  // 返回条数上限：不传时用默认值 2000
  limit: z.number().int().min(1).max(2000).optional(),
  // 分页偏移：大文件夹（几千条）配合 limit 翻页取全量（返回 nextOffset/hasMore）
  offset: z.number().int().min(0).optional(),
});

async function listBookmarks(
  args: unknown,
  _onProgress?: (t: string) => void,
  _s?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const { parentId, folderPath, limit, offset = 0 } = listBookmarksSchema.parse(args);
  let pid = parentId;
  if (!pid && folderPath) {
    pid = await findFolderByPath(folderPath);
    if (!pid) throw new Error(`找不到文件夹：${folderPath}，可用 list_all_folders 查看现有路径`);
  }
  const defaultLimit = await getToolLimit();
  const useLimit = limit ?? Math.min(defaultLimit, 2000);
  /*
   * 不传目标时读**用户眼前那个文件夹**，而不是书签栏。
   *
   * 这条比创建类更隐蔽：模型整理「软件工具」前先 list_bookmarks 摸清结构，
   * 如果它读到的是书签栏（3 个文件夹），它会基于一份错误的清单去整理，
   * 然后按错误的清单创建/移动。范围读错，后面做什么都错。
   */
  pid = pid ? await assertFolder(pid) : await assertFolder(undefined, ctx?.focusFolderId);
  const children = await chrome.bookmarks.getChildren(pid);
  const items = children.slice(offset, offset + useLimit);
  const folderName = (await resolvePath(pid)).split(' > ').pop() ?? pid;
  const [node] = await chrome.bookmarks.get(pid).catch(() => []);
  /*
   * 列到根层时，必须把“其他根有多少书签”一并说清。
   * 否则模型只看见书签栏的 16 个文件夹，很容易把这里当成整个书签库，
   * 进而把「其他书签」根层的合法书签叫成“游离”，或硬造同名分类。
   */
  const isRoot = !!node && (node.parentId === undefined || node.parentId === '0');
  const rootOverview = isRoot ? summarizeRoots(await chrome.bookmarks.getTree()) : null;
  const out = {
    parentId: pid,
    folder: folderName,
    path: await resolvePath(pid),
    scope: isRoot ? 'root' : 'folder',
    directBookmarks: children.filter((n) => n.url).length,
    directFolders: children.filter((n) => !n.url).length,
    ...(rootOverview ? { roots: rootOverview.roots } : {}),
    total: children.length,
    shown: items.length,
    offset,
    nextOffset: offset + items.length < children.length ? offset + items.length : undefined,
    hasMore: offset + items.length < children.length,
    truncated: children.length > items.length,
    note: undefined as string | undefined,
    // 直接子项都在同一文件夹，path 已在顶部；逐条重复只会白烧 token
    items: items.map((n) => serializeBookmark(n)),
  };
  /*
   * 按**完整条目**收缩，而不是等 agent 层把 JSON 拦腰截断。
   *
   * 2000 条大文件夹 ~10 万字符，旧实现会变成半条记录 + 无法 JSON.parse，
   * 模型既读不全也接不上 nextOffset。这里留出 55k 字符预算，超了就从尾部
   * 去掉整条并把 nextOffset 指回来——返回的永远是合法 JSON。
   */
  const MAX_LIST_CHARS = 55_000;
  let encoded = JSON.stringify(out);
  while (out.items.length > 1 && encoded.length > MAX_LIST_CHARS) {
    const keep = Math.max(1, Math.floor(out.items.length * 0.8));
    out.items = out.items.slice(0, keep);
    out.shown = keep;
    const end = offset + keep;
    out.nextOffset = end < children.length ? end : undefined;
    out.hasMore = end < children.length;
    out.truncated = true;
    out.note ??= `结果过长已截断：本次只返回前 ${keep} 条。用 nextOffset 分页继续。`;
    encoded = JSON.stringify(out);
  }
  return { result: encoded };
}

const searchBookmarksSchema = z.object({
  // trim 在前：`" "` 长度 1 原本能过校验，而 chrome.bookmarks.search(" ")
  // 会命中任何标题里有空格的书签，等于把上限灌进上下文
  query: z.string().trim().min(1).max(100),
  // 默认 50：搜索是"先定位再操作"，不是"导出全库"。默认 2000 会把一次普通搜索
  // 变成几万 token 的超大回填，模型反而更难找到目标。需要更多时显式传 limit/offset。
  limit: z.number().int().min(1).max(2000).optional(),
  offset: z.number().int().min(0).optional(),
  /** true = 混合检索（语义 + 关键词），默认仅关键词 */
  semantic: z.boolean().optional(),
});

async function searchBookmarks(args: unknown): Promise<ToolOutput> {
  const { query, limit = 50, offset = 0, semantic = false } = searchBookmarksSchema.parse(args);
  /*
   * 语义分支：复用 UI 的同一套融合排序（精确置顶 + 关键词/向量加权）。
   * 这里在内存里现场建索引，不读 storage——Service Worker 与 UI 各自持有一份，
   * 避免两个写入方同时改同一个 manifest。语义结果上限 200（与 keywordHits 一致）。
   */
  if (semantic) {
    const tree = await chrome.bookmarks.getTree();
    const roots = tree[0]?.children ?? [];
    const all = fuseSearch(buildEntriesFromRoots(roots), query, { limit: 200 });
    const page = all.slice(offset, offset + limit);
    const items = page.map((hit) => ({
      id: hit.id,
      title: hit.title,
      url: hit.url,
      folder: false,
      path: hit.path,
      match: hit.reason,
      score: hit.score,
    }));
    const nextOffset = offset + items.length < all.length ? offset + items.length : undefined;
    return {
      result: JSON.stringify({
        query,
        semantic: true,
        total: all.length,
        shown: items.length,
        offset,
        nextOffset,
        hasMore: nextOffset !== undefined,
        truncated: all.length >= 200 || nextOffset !== undefined,
        ...(all.length >= 200 ? { note: '语义检索最多返回 200 条；需要更多请收窄关键词或改用关键词检索。' } : {}),
        items,
      }),
    };
  }
  const nodes = await chrome.bookmarks.search(query);
  const items = nodes.slice(offset, offset + limit);
  const paths = await resolvePaths(items.map((n) => n.id));
  const itemRows = items.map((n) => ({ ...serializeBookmark(n), path: paths.get(n.id) }));

  const build = (rows: typeof itemRows, sizeLimited = false) => {
    const omitted = nodes.length - offset - rows.length;
    const truncated = omitted > 0 || sizeLimited;
    const note = sizeLimited
      ? `结果过长已截断：只返回前 ${rows.length} 条。用 nextOffset 继续，或把关键词收窄。`
      : omitted > 0
        ? `共匹配 ${nodes.length} 条，本次从第 ${offset} 条起返回 ${rows.length} 条，另有 ${omitted} 条未返回；用 nextOffset 继续、把关键词收窄，或用 list_bookmarks 到具体文件夹里逐层看。`
        : undefined;
    return {
      query,
      total: nodes.length,
      shown: rows.length,
      offset,
      nextOffset: offset + rows.length < nodes.length ? offset + rows.length : undefined,
      hasMore: offset + rows.length < nodes.length,
      truncated,
      ...(omitted > 0 ? { omitted } : {}),
      ...(note ? { note } : {}),
      items: rows,
    };
  };

  let out = build(itemRows);
  let encoded = JSON.stringify(out);
  // 与 list_bookmarks 同一条原则：按整条收缩，保证返回是合法 JSON 且 nextOffset 可续
  const MAX_SEARCH_CHARS = 55_000;
  while (itemRows.length > 1 && encoded.length > MAX_SEARCH_CHARS) {
    const keep = Math.max(1, Math.floor(out.items.length * 0.8));
    out = build(itemRows.slice(0, keep), true);
    encoded = JSON.stringify(out);
  }
  return { result: encoded };
}

const getRecentSchema = z.object({
  count: z.number().int().min(1).max(20).optional(),
  // 只看最近 N 天（按 dateAdded 过滤，跨全部文件夹）；不传则用 chrome.bookmarks.getRecent
  days: z.number().int().min(1).max(3650).optional(),
});

async function getRecentBookmarks(args: unknown): Promise<ToolOutput> {
  const { count = 10, days } = getRecentSchema.parse(args);
  let nodes: chrome.bookmarks.BookmarkTreeNode[];
  if (days !== undefined) {
    // 全树遍历 + 时间过滤：getRecent 只支持数量，无法按天筛选
    const tree = await chrome.bookmarks.getTree();
    const since = Date.now() - days * 86_400_000;
    const hits: { n: chrome.bookmarks.BookmarkTreeNode; t: number }[] = [];
    const walk = (ns: chrome.bookmarks.BookmarkTreeNode[]) => {
      for (const n of ns) {
        if (n.url) hits.push({ n, t: n.dateAdded ?? 0 });
        if (n.children) walk(n.children);
      }
    };
    walk(tree[0]?.children ?? []);
    hits.sort((a, b) => b.t - a.t);
    nodes = hits.filter((h) => h.t >= since).slice(0, count).map((h) => h.n);
  } else {
    nodes = await chrome.bookmarks.getRecent(count);
  }
  const paths = await resolvePaths(nodes.map((n) => n.id));
  const items = nodes.map((n) => ({ ...serializeBookmark(n), path: paths.get(n.id) }));
  return { result: JSON.stringify({ count: items.length, days, items }) };
}

const getPathSchema = z.object({ bookmarkId: z.string() });

async function getFolderPath(args: unknown): Promise<ToolOutput> {
  const { bookmarkId } = getPathSchema.parse(args);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  return { result: JSON.stringify({ id: bookmarkId, title: node.title, path: await resolvePath(bookmarkId), folder: !node.url }) };
}

/*
 * 标题一律先 `.trim()` 再 `.min(1)`。
 *
 * 顺序不能反：`z.string().min(1).trim()` 会让 `"   "`（长度 3）通过校验，
 * 然后被 trim 成空串——存进去的标题就是空的。而 `.trim().min(1)` 会先修剪
 * 再判定，直接拒绝纯空格。界面用的是 `node.title || '(未命名)'`，空串会显示成
 * (未命名) 看起来正常，实际数据已经脏了；纯空格更糟——它是真值，渲染成几个空格，
 * 那一行既不像书签也不像 (未命名)，用户找不到也点不中。
 */
const createFolderSchema = z.object({
  title: z.string().trim().min(1).max(100),
  parentId: z.string().optional(),
  /** 路径定位（如"书签栏 > 软件工具"），与 parentId 二选一 */
  parentPath: z.string().optional(),
});

async function createFolder(args: unknown, _onProgress?: (t: string) => void, _s?: AbortSignal, ctx?: ToolContext): Promise<ToolOutput> {
  const { title, parentId, parentPath } = createFolderSchema.parse(args);
  let explicit = parentId;
  if (!explicit && parentPath) {
    explicit = await findFolderByPath(parentPath);
    if (!explicit) throw new Error(`找不到文件夹：${parentPath}，可用 list_all_folders 查看现有路径`);
  }
  const pid = await assertFolder(explicit, ctx?.focusFolderId);
  const node = await jCreate({ parentId: pid, title });
  const path = await resolvePath(node.id);
  /*
   * 真实落点必须回传给模型。
   *
   * 这是 0.2.170 修的核心缺陷：整理某个文件夹时模型不传 parentId，
   * 新子分类全落到书签栏根，而它以为"已经整理好了"——因为返回里没写它建在哪。
   * 现在 path 一定带上完整路径；若落点来自兜底（既没 parentId 也没 parentPath），
   * 额外给一句 warning，模型有机会自查。
   */
  const usedFallback = !explicit;
  return {
    result: JSON.stringify({
      created: serializeBookmark(node),
      path,
      ...(usedFallback
        ? {
            warning:
              '本次没有指定 parentId，文件夹建在了「' +
              path +
              '」。如果这是"整理某个文件夹"的操作，新子分类应当建在被整理的那个文件夹内部——请先把它移动到位，或删掉重建并显式传 parentId。',
          }
        : {}),
    }),
  };
}

const createBookmarkSchema = z.object({
  title: z.string().trim().min(1).max(200),
  // 宽松 schema + 内部校验：与 create_bookmarks 一致，避免严格 .url() 整批失败
  url: z.string().min(1).max(2000),
  parentId: z.string().optional(),
});

async function createBookmark(args: unknown, _onProgress?: (t: string) => void, _s?: AbortSignal, ctx?: ToolContext): Promise<ToolOutput> {
  const { title, url, parentId } = createBookmarkSchema.parse(args);
  let finalUrl = url.trim();
  try {
    new URL(finalUrl);
  } catch {
    throw new Error(`URL 格式无效：${url}`);
  }
  const pid = await assertFolder(parentId, ctx?.focusFolderId);
  const node = await jCreate({ parentId: pid, title, url: finalUrl });
  return { result: JSON.stringify({ created: serializeBookmark(node), path: await resolvePath(node.id) }) };
}

const createBookmarksSchema = z.object({
  parentId: z.string().optional(),
  parentPath: z.string().optional(),
  // url 不在此处强校验（整体拒绝会让单项非法导致全批失败）：工具内部逐条校验
  items: z
    .array(z.object({ title: z.string().trim().min(1).max(200), url: z.string().min(1).max(500) }))
    .min(1)
    .max(50),
});

/** 批量创建书签（一次最多 50 条；支持 parentId 或 parentPath 定位目标文件夹；非法项单独失败） */
async function createBookmarks(
  args: unknown,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { parentId, parentPath, items } = createBookmarksSchema.parse(args);
  let pid = parentId;
  if (!pid && parentPath) {
    pid = await findFolderByPath(parentPath);
    if (!pid) throw new Error(`找不到文件夹：${parentPath}，可用 list_all_folders 查看现有路径`);
  }
  pid = pid ? await assertFolder(pid) : await assertFolder(undefined, ctx?.focusFolderId);
  const created: { title: string; url: string; id: string }[] = [];
  const failures: { title: string; error: string }[] = [];
  let createdCount = 0;
  for (const it of items) {
    throwIfAborted(createdCount > 0 ? `已创建 ${createdCount}/${items.length} 条` : undefined);
    try {
      new URL(it.url); // 逐条校验：非法 URL 只记失败，不影响其他项
      const node = await jCreate({ parentId: pid, title: it.title, url: it.url });
      created.push({ title: node.title, url: node.url ?? '', id: node.id });
    } catch (e) {
      failures.push({ title: it.title, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    result: JSON.stringify({
      created: created.length,
      failed: failures.length,
      failures,
      folder: await resolvePath(pid),
      note:
        failures.length === 0
          ? `已创建 ${created.length} 个书签到「${await resolvePath(pid)}」。`
          : `${created.length} 个创建成功，${failures.length} 个失败（${failures.map((f) => f.error).join('；')}）。`,
    }),
  };
}

const moveSchema = z.object({ bookmarkId: z.string(), parentId: z.string(), index: z.number().int().min(0).optional() });

async function moveBookmark(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, parentId, index } = moveSchema.parse(args);
  await ensureRoots(); // 与其余工具一致：SW 重启后先初始化根集合，根防护才生效
  if (isRoot(bookmarkId)) throw new Error('浏览器根文件夹不可移动');
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  if (!nodes[0]) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  const pid = await assertFolder(parentId);
  await assertNoCycle(bookmarkId, pid);
  // 移动前先解析来源路径：move 之后 bookmarkId 已在新位置，resolvePath 会返回新路径
  const fromPath = await resolvePath(bookmarkId);
  const node = await jMove(bookmarkId, { parentId: pid, ...(index !== undefined ? { index } : {}) });
  return {
    result: JSON.stringify({
      moved: serializeBookmark(node),
      fromPath,
      toPath: `${await resolvePath(pid)} > ${node.title}`,
    }),
  };
}

const renameSchema = z.object({ bookmarkId: z.string(), title: z.string().trim().min(1).max(200) });

async function renameBookmark(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, title } = renameSchema.parse(args);
  await ensureRoots(); // 与其余工具一致：SW 重启后先初始化根集合，根防护才生效
  if (isRoot(bookmarkId)) throw new Error('浏览器根文件夹不可重命名');
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  if (!nodes[0]) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  const node = await jUpdate(bookmarkId, { title });
  return { result: JSON.stringify({ renamed: serializeBookmark(node), path: await resolvePath(node.id) }) };
}

const updateUrlSchema = z.object({ bookmarkId: z.string(), url: z.string().url() });

async function updateBookmarkUrl(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, url } = updateUrlSchema.parse(args);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  if (!node.url) throw new Error('文件夹没有 URL，无法修改');
  const updated = await jUpdate(bookmarkId, { url });
  return { result: JSON.stringify({ updated: serializeBookmark(updated) }) };
}

const checkUrlsSchema = z.object({
  // 宽松 schema：书签 URL 可能含未编码中文/空格，严格 .url() 会让整批失败；
  // 无效条目在工具内部跳过并计入 skipped
  urls: z.array(z.string()).min(1).max(50),
});

async function checkUrls(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { urls } = checkUrlsSchema.parse(args);
  const unique = [...new Set(urls)].slice(0, 50);
  const valid: string[] = [];
  const skipped: string[] = [];
  for (const u of unique) {
    try {
      new URL(u);
      valid.push(u);
    } catch {
      skipped.push(u);
    }
  }
  // 并发池限 5：避免一次性打满 20 个并发请求（宿主网络/站点压力），顺序保持原输入
  const results: Record<string, unknown>[] = new Array(valid.length);
  let cursor = 0;
  /*
   * 进度上报：此前 check_urls **既不报进度也不检查取消**——
   * 用户看不到"正在检测 12/50"，也就无从判断该不该点取消；
   * 而点了取消，50 个 URL × 5 并发 × 8s 超时最坏要跑 **80 秒**。
   *
   * 与 check_urls_bulk 一样节流上报（每 250ms 一次），并检查取消。
   */
  let done = 0;
  let lastReport = 0;
  const workers = Array.from({ length: Math.min(5, valid.length) }, async () => {
    while (cursor < valid.length) {
      throwIfAborted();
      const i = cursor++;
      results[i] = await checkOneUrl(valid[i]!);
      done++;
      const now = Date.now();
      if (onProgress && (now - lastReport > 250 || done === valid.length)) {
        lastReport = now;
        onProgress(`正在检测链接 ${done}/${valid.length}…`);
      }
    }
  });
  await Promise.all(workers);
  const out = results as Record<string, unknown>[];
  // 逐条输出 skipped，保持每条 entry 的 url 都是字符串（聚合为数组会让模型读到不一致的形状）
  for (const u of skipped) out.push({ url: u, status: 'skipped', message: 'URL 格式无效，已跳过' });
  return { result: JSON.stringify(out) };
}

const checkUrlsBulkSchema = z.object({
  // 大规模批量检测（成千上万条）：工具内部并发完成，只把摘要回填给模型
  urls: z.array(z.string()).min(1).max(20_000),
  // 并发数：默认 20（速度与站点压力平衡），可调 1~50
  maxConcurrent: z.number().int().min(1).max(50).optional(),
  // 单条超时（毫秒）：默认 8000，可调 2000~30000
  timeoutMs: z.number().int().min(2000).max(30_000).optional(),
  // 明细返回上限：默认 200 条死链；0 = 只返回统计（省上下文）
  maxDeadList: z.number().int().min(0).max(500).optional(),
});

/**
 * 大规模链接存活检测（check_urls 的超集）：
 * - 一次调用可检测上万条（去重后），并发池 + 单条超时，任何一条失败都不阻塞整体
 * - 通过 onProgress 上报进度（UI 工具块实时显示，SW 也因事件保持活跃）
 * - 结果回填模型时只含摘要 + 死链明细（上限内），避免撑爆上下文
 */
async function checkUrlsBulk(
  args: unknown,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { urls, maxConcurrent = 20, timeoutMs = 8_000, maxDeadList = 200 } = checkUrlsBulkSchema.parse(args);
  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return { result: JSON.stringify({ total: 0, ok: 0, dead: 0, note: '没有可检测的 URL。' }) };
  }
  const results: Record<string, unknown>[] = new Array(unique.length);
  let cursor = 0;
  let done = 0;
  let lastReport = 0;
  const tick = () => {
    if (!onProgress) return;
    done++;
    // 节流：每 250ms 或全部完成时上报一次（避免高频事件刷屏 UI）
    const now = Date.now();
    if (now - lastReport < 250 && done < unique.length) return;
    lastReport = now;
    const pct = Math.round((done / unique.length) * 100);
    onProgress(`正在检测链接 ${done}/${unique.length}（${pct}%）…`);
  };
  const workers = Array.from({ length: Math.min(maxConcurrent, unique.length) }, async () => {
    while (cursor < unique.length) {
      throwIfAborted();
      const i = cursor++;
      results[i] = await checkOneUrl(unique[i]!, timeoutMs);
      tick();
    }
  });
  await Promise.all(workers);

  const dead: Record<string, unknown>[] = [];
  let ok = 0;
  let denied = 0;
  let timeout = 0;
  let skipped = 0;
  let other = 0;
  for (const r of results) {
    if (r.status === 'ok') ok++;
    else if (r.status === 'denied') denied++;
    else if (r.status === 'timeout') {
      timeout++;
      dead.push(r);
    } else if (r.status === 'dead') {
      dead.push(r);
    } else if (r.status === 'skipped') {
      skipped++; // 非 http(s) 链接：不判死
    } else {
      other++;
      dead.push(r);
    }
  }
  const deadList = dead.slice(0, maxDeadList);
  return {
    result: JSON.stringify({
      total: unique.length,
      ok,
      dead: dead.length,
      denied,
      timeout,
      skipped,
      error: other,
      deadList,
      note: `检测完成：${ok} 个可访问，${dead.length} 个不可访问${skipped > 0 ? `，${skipped} 个非 http(s) 已跳过` : ''}${maxDeadList > 0 && dead.length > deadList.length ? `（仅列出前 ${deadList.length} 条明细）` : ''}。`,
    }),
  };
}

// 宽松 schema：书签 URL 可能含未编码中文/空格，严格 .url() 会让整批失败；
// 无效条目由 classifyOneUrl 内部降级为 unknown（与 check_urls 一致，避免整批拒绝）
const classifyUrlsSchema = z.object({ urls: z.array(z.string().min(1)).min(1).max(500) });

/** 首页文件：路径为空、/、或 index.* 等（视为主页面） */
const INDEX_FILE = /^(index|default|home)(\.\w+)?$/;

/** URL 类型启发式（不联网）：供 classify_urls 与 cleanup_sweep 共用 */
export function classifyOneUrl(raw: string): { url: string; type: 'root' | 'page' | 'sub' | 'deep' | 'unknown'; pathDepth: number; note: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { url: raw, type: 'unknown', pathDepth: -1, note: 'URL 格式无效' };
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  // 文件扩展名：2-5 位纯字母；纯数字后缀（/1.2、/v2.0）是版本号/编号，不算文件
  const hasExt = /\.[a-z]{2,5}$/i.test(last) && !/\.\d+$/.test(last);
  const hasQuery = parsed.search.length > 0;
  const depth = segments.length;

  let type: 'root' | 'page' | 'sub' | 'deep';
  let note = '';
  if (depth === 0 || (depth === 1 && INDEX_FILE.test(last))) {
    type = 'root';
    note = '主页面';
  } else if (depth === 1 && !hasExt && !hasQuery) {
    type = 'page';
    note = '浅层栏目页';
  } else if (depth <= 2 && !hasQuery) {
    type = 'sub';
    note = '子页面';
  } else {
    type = 'deep';
    note = hasQuery ? '深层页面（带查询参数）' : '深层子页面';
  }
  return { url: raw, type, pathDepth: depth, note };
}

/**
 * 批量分类 URL 类型（启发式，不联网）：
 * - root：主页面（域名根 / index.*）
 * - page：浅层页面（1 段路径，无文件扩展名）——如 /about /docs，通常是主站栏目页
 * - sub：子页面（2 段路径，无查询参数）
 * - deep：深层子页面（3+ 段路径，或带查询参数的页面）——文章/文档页，清理场景优先考虑
 * 用于「只保留主页面」类整理任务：模型先分类，再结合 check_urls 实测存活决定去留。
 */
async function classifyUrls(args: unknown): Promise<ToolOutput> {
  const { urls } = classifyUrlsSchema.parse(args);
  const unique = [...new Set(urls)].slice(0, 500);
  const items = unique.map((raw) => classifyOneUrl(raw));
  const byType = items.reduce<Record<string, number>>((acc, it) => {
    acc[it.type] = (acc[it.type] ?? 0) + 1;
    return acc;
  }, {});
  return {
    result: JSON.stringify({
      total: items.length,
      byType,
      note: 'root=主页面，page=栏目页，sub=子页面，deep=深层子页面（清理时优先考虑）。',
      items,
    }),
  };
}

const stageOrganizeSchema = z.object({
  /** 要整理的文件夹；省略时用本轮聚焦文件夹 */
  folderId: z.string().optional(),
});

/**
 * 开一个整理暂存批次。
 *
 * 为什么要有这个工具：用户默认希望"先看看再落位"（见设置项 organizeStaging）。
 * 模型调用它拿到 batchId 后，把新分类**建在 batchId 下**、把书签**移到 batchId 里**，
 * 用户会在「整理记录」里看到这批改动并决定：应用到原文件夹 / 放到书签栏 / 放弃。
 *
 * 不在这里直接做整理：分类决策是模型的活，工具只提供"安全的落点"。
 */
async function stageOrganize(
  args: unknown,
  _onProgress?: (t: string) => void,
  _s?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const { folderId } = stageOrganizeSchema.parse(args);
  // 设置里关掉了暂存，就不能靠系统提示"默认"绕过用户的选择：这里硬拒绝，
  // 模型会改走直接落位，而不是一边说关了、一边偷偷开批次。
  if ((await organizeStagingEnabled()) === false) {
    throw new Error('整理暂存区已在设置中关闭；请直接在该文件夹内部创建子分类并移动书签，不要开暂存批次。');
  }
  const targetId = folderId ?? ctx?.focusFolderId;
  if (!targetId) {
    throw new Error('需要指定要整理的文件夹（folderId），或先在界面上选中一个文件夹');
  }
  const batch = await stageBatch(targetId);
  return {
    result: JSON.stringify({
      batchId: batch.batchId,
      title: batch.title,
      originFolderId: batch.targetParentId,
      usage:
        `接下来把新分类建在 batchId（${batch.batchId}）下：create_folder 传 parentId="${batch.batchId}"，` +
        `move_bookmarks 的目标也是它。整理完成后如实告诉用户"已放进自动整理暂存区，等待确认"，` +
        `不要声称已经改进用户的文件夹——落位是用户在界面上点的（原文件夹 / 书签栏 / 任意文件夹）。`,
    }),
  };
}

/** 读取用户当前的整理落位设置（默认开启暂存） */
async function organizeStagingEnabled(): Promise<boolean> {
  const saved = (await chrome.storage.local.get(CONFIG_STORAGE_KEY).catch(() => ({}))) as Record<string, unknown>;
  const config = resolveConfig(saved[CONFIG_STORAGE_KEY] as Parameters<typeof resolveConfig>[0]);
  return config.organizeStaging !== false;
}

const organizeFolderSchema = z.object({
  folderId: z.string().optional(),
  folderPath: z.string().optional(),
  /**
   * 整理范围。
   * direct（默认）：只处理目标文件夹的直接子书签，保持既有语义不变；
   * deep：递归处理目标文件夹内部（任意层子文件夹）的书签。
   * 必须显式传 deep——默认放宽会把用户没让动的深层书签一起搬走。
   */
  scope: z.enum(['direct', 'deep']).optional(),
  plan: z
    .array(
      z.object({
        folder: z.string().trim().min(1).max(80),
        bookmarkIds: z.array(z.string().min(1)).min(1).max(500),
      }),
    )
    .min(1)
    .max(40),
  dryRun: z.boolean().optional(),
  // 省略按设置；true 在设置关闭时会被拒绝；false 允许用户明确要求直接落位
  staging: z.boolean().optional(),
});

/**
 * 一次完成整理：建分类 + 批量移动。
 *
 * 为什么需要它：整理一个 5 类的文件夹，旧流程是 stage + 5 次 create_folder + 5 次 move，
 * 至少 11 次模型往返；每次往返都要重发 5k+ token 的工具定义，用户等的是十几秒到几十秒。
 * 这里把「建/复用分类 + 移动」合成一个原子工具调用，模型只需先 list 一次拿 id。
 *
 * 落位规则与 stage_organize 共用同一套组织逻辑：默认搬进真实暂存批次，用户确认后才落位；
 * 设置关闭或用户明确要求时直接整理进原文件夹。任何一步失败都保留已做的部分并报进度，
 * 便于用户撤销或重试，绝不谎报全成。
 */
async function organizeFolder(
  args: unknown,
  onProgress?: (t: string) => void,
  signal?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  throwIfAborted();
  const { folderId, folderPath, scope, plan, dryRun = false, staging } = organizeFolderSchema.parse(args);

  let targetId: string;
  if (folderId) {
    targetId = await assertFolder(folderId);
  } else if (folderPath) {
    const found = await findFolderByPath(folderPath);
    if (!found) throw new Error(`找不到文件夹：${folderPath}，可用 list_all_folders 查看现有路径`);
    targetId = await assertFolder(found);
  } else {
    targetId = await assertFolder(undefined, ctx?.focusFolderId);
  }

  const configuredStaging = await organizeStagingEnabled();
  if (configuredStaging === false && staging === true) {
    throw new Error('整理暂存区已在设置中关闭；不能强行开批次。请直接整理，或让用户在设置里重新开启暂存。');
  }

  const targetPath = await resolvePath(targetId);
  const targetName = targetPath.split(' > ').pop() ?? targetId;
  const mode = scope ?? 'direct';
  const children = await chrome.bookmarks.getChildren(targetId).catch(() => []);
  const direct = new Map(children.filter((n) => n.url).map((n) => [n.id, n]));
  /*
   * deep：把目标文件夹内部（任意层子文件夹）的书签也纳入可整理范围。
   *
   * 真实大类通常只有子文件夹、书签都在 1–2 层下面；旧实现只认直接子书签，
   * 于是「整理 AI 工具（10 个子类、142 条）」永远报错或只能空转。
   * 范围仍然严格限制在 targetId 子树内：扫描只在这棵树里做，别处的书签仍会被拒绝。
   */
  let allowed = direct;
  let deepScanned = 0;
  if (mode === 'deep') {
    const sub = await chrome.bookmarks.getSubTree(targetId).catch(() => []);
    const deep = new Map<string, chrome.bookmarks.BookmarkTreeNode>();
    const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
      for (const n of nodes) {
        if (n.url) deep.set(n.id, n);
        else walk(n.children ?? []);
      }
    };
    walk(sub[0]?.children ?? []);
    allowed = deep;
    deepScanned = deep.size;
  }
  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  /*
   * 先查 plan 内的重复 id，再查“是不是直接子项”。
   * 顺序很重要：同一条书签被列进两个分类，是调用方自己的结构性错误；
   * 若先查直接子项，会被上一步移动后的状态误报成“跨文件夹”，
   * 模型收到的下一步建议就完全跑偏了。
   */
  const occurrences = new Map<string, number>();
  for (const item of plan) {
    for (const id of item.bookmarkIds) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
  }
  const duplicate = [...occurrences.entries()].find(([, n]) => n > 1);
  if (duplicate) throw new Error(`书签 id 在 plan 里重复出现：${duplicate[0]}；每条书签只能归入一个分类`);
  for (const item of plan) {
    const title = item.folder.replace(/\s+/g, ' ').trim();
    const ids = groups.get(title) ?? [];
    for (const id of item.bookmarkIds) {
      const node = allowed.get(id);
      if (!node) {
        if (mode === 'deep') {
          /*
           * 深整理的失败必须分清三种情况：id 不存在 / 这是文件夹 / 书签在目标子树外。
           * 混成一句「不在范围内」时，模型无法判断该换 id 还是换范围，只会原样重试。
           */
          const existing = (await chrome.bookmarks.get(id).catch(() => []))[0];
          if (!existing) throw new Error(`书签不存在（id: ${id}）；请先 list_bookmarks / get_folder_content 取真实 id`);
          if (!existing.url) {
            throw new Error(
              `节点 ${id}「${existing.title}」是文件夹，organize_folder 只移动书签；要搬文件夹请用 move_bookmark / merge_folders`,
            );
          }
          throw new Error(
            `书签 ${id}「${existing.title}」不在文件夹「${targetName}」的子结构里；` +
              '深整理（scope:"deep"）只接受这个文件夹内部的书签，不能移动别处的书签',
          );
        }
        throw new Error(
          `书签 ${id} 不是文件夹「${targetName}」的直接子书签；` +
            '如果它在这个文件夹的子文件夹里，改用 scope:"deep" 递归整理；' +
            '否则请先 list_bookmarks 重新取当前文件夹的直接子项，不要移动别的文件夹里的书签',
        );
      }
      seen.add(id);
      ids.push(id);
    }
    groups.set(title, ids);
  }
  const total = seen.size;
  throwIfAborted(`已校验 ${total} 条`);

  /*
   * deep：记住每条书签原本所在的文件夹。
   * 暂存「放弃」的语义是回到整理前；没有这份记录，142 条来自十个子文件夹的书签
   * 会被平铺回目标根，用户看到的是一次新的打乱（见 organize-staging 的 discardBatch）。
   */
  const origins: Record<string, string> = {};
  if (mode === 'deep') {
    for (const id of seen) {
      const parent = allowed.get(id)?.parentId;
      if (parent) origins[id] = parent;
    }
  }

  const useStaging = staging ?? configuredStaging;
  let containerId = targetId;
  let batch: Awaited<ReturnType<typeof stageBatch>> | null = null;
  if (useStaging && !dryRun) {
    batch = await stageBatch(targetId);
    containerId = batch.batchId;
    if (mode === 'deep') await rememberBatchOrigins(batch.batchId, origins);
  }
  const existingChildren = await chrome.bookmarks.getChildren(containerId).catch(() => []);
  const existingFolders = new Map(
    existingChildren.filter((n) => !n.url).map((n) => [(n.title || '').trim(), n]),
  );

  let created = 0;
  let reused = 0;
  let moved = 0;
  const failures: { bookmarkId: string; folder: string; error: string }[] = [];
  const actions: { folder: string; count: number; action: 'create' | 'reuse' | 'preview' }[] = [];
  for (const [title, ids] of groups) {
    throwIfAborted(`已移动 ${moved}/${total} 条`);
    const existing = existingFolders.get(title);
    if (dryRun) {
      actions.push({ folder: title, count: ids.length, action: existing ? 'reuse' : 'preview' });
      if (existing) reused += 1;
      else created += 1;
      continue;
    }
    let folderId: string;
    if (existing) {
      folderId = existing.id;
      reused += 1;
      actions.push({ folder: title, count: ids.length, action: 'reuse' });
    } else {
      const node = await jCreate({ parentId: containerId, title });
      folderId = node.id;
      existingFolders.set(title, node);
      created += 1;
      actions.push({ folder: title, count: ids.length, action: 'create' });
    }
    for (const id of ids) {
      throwIfAborted(`已移动 ${moved}/${total} 条`);
      try {
        await jMove(id, { parentId: folderId });
        moved += 1;
      } catch (e) {
        // 单条失败不能让整次整理变成"全没做"：已建分类、已移动的书签都真实存在，
        // 必须如实回报，模型才不会重试整批、把成功的再搬一次。
        failures.push({ bookmarkId: id, folder: title, error: e instanceof Error ? e.message : String(e) });
      }
      onProgress?.(`整理中：${moved}/${total} 条`);
    }
  }

  /*
   * 深整理把书签从旧子文件夹里抽走后，旧文件夹会变空。
   * 工具**不删**它们（删文件夹走删除通道），但必须把这件事说清楚，
   * 否则用户会以为「整理完怎么还挂着十来个空壳」。
   * 暂存模式下不动用户结构，等用户「应用」后才可能变空——那一步在整理记录里，不在这里报。
   */
  const emptiedFolders: { id: string; title: string; path: string }[] = [];
  if (mode === 'deep' && !dryRun && !useStaging) {
    for (const pid of new Set(Object.values(origins))) {
      if (pid === targetId) continue; // 目标本身还有新分类，不会空
      const left = await chrome.bookmarks.getChildren(pid).catch(() => []);
      if (left.length > 0) continue;
      const nodes = await chrome.bookmarks.get(pid).catch(() => []);
      const node = nodes[0];
      if (node && !node.url) {
        emptiedFolders.push({ id: node.id, title: node.title || '(未命名)', path: await resolvePath(node.id) });
      }
    }
  }

  const sourceFolderCount = new Set(Object.values(origins)).size;
  const deepLine = mode === 'deep' ? `深整理：范围内共 ${deepScanned} 条书签。` : '';
  const emptyLine =
    emptiedFolders.length > 0
      ? `其中 ${emptiedFolders.length} 个旧子文件夹已清空（不会自动删除；需要清理请用 propose_deletions 或手动处理）。`
      : '';
  const stagingLine =
    useStaging && mode === 'deep' && !dryRun
      ? `本批从 ${sourceFolderCount} 个已有子文件夹移出书签；应用后这些子文件夹会变空（不会自动删除），放弃时书签会回到各自原子文件夹。`
      : '';
  const summary = {
    dryRun: dryRun || undefined,
    ...(useStaging && !dryRun ? { staged: true as const } : {}),
    ...(batch ? { batchId: batch.batchId } : {}),
    ...(mode === 'deep' ? { scope: 'deep' as const, deepScanned, sourceFolderCount } : {}),
    targetId,
    targetPath,
    total,
    folderCount: groups.size,
    createdFolders: created,
    reusedFolders: reused,
    moved,
    failed: failures.length,
    ...(failures.length > 0 ? { failures: failures.slice(0, 10) } : {}),
    ...(emptiedFolders.length > 0 ? { emptiedFolders: emptiedFolders.slice(0, 20) } : {}),
    actions,
    note: dryRun
      ? `预览：将创建 ${created} 个分类、复用 ${reused} 个分类，移动 ${total} 条书签；没有改动任何书签。` + deepLine
      : useStaging
        ? `已放进「自动整理」暂存区（批次 ${batch?.batchId}），等待用户在「整理记录」里确认落位；` +
          (failures.length > 0
            ? `其中 ${failures.length} 条移动失败，可在确认前重试或放弃。`
            : '不要声称已经改进用户的文件夹。') +
          stagingLine
        : `已直接整理到「${targetPath}」：新建 ${created} 个、复用 ${reused} 个分类，移动 ${moved} 条书签` +
          (failures.length > 0 ? `；${failures.length} 条失败，可重试失败项。` : '。') +
          emptyLine,
  };
  return { result: JSON.stringify(summary) };
}

const autoCategorizeSchema = z.object({
  // 目标文件夹：folderId / folderPath 二选一，都不传则用书签栏
  folderId: z.string().optional(),
  folderPath: z.string().optional(),
  // 组内书签数达到该值才建文件夹（默认 2：低于 2 条留在原地）
  minGroupSize: z.number().int().min(1).max(50).optional(),
  // 最多创建多少个分类文件夹（默认 25，防产生过多零碎文件夹）
  maxGroups: z.number().int().min(1).max(100).optional(),
  // 是否把溢出组（数量超过 maxGroups 的部分）并入「其他」文件夹（默认 false：留在原地）
  foldOverflow: z.boolean().optional(),
  // 只出计划、不创建文件夹也不移动（建议先预览）
  dryRun: z.boolean().optional(),
});

/**
 * 自动分类（面向 1000+ 大书签库的核心工具）：
 * 工具内部按注册域名聚类 → 批量创建分类文件夹 → 批量移动，一次调用完成全量整理。
 * 模型只接收统计摘要，无需逐条决策，轮次与上下文占用与书签数量无关。
 */
async function autoCategorize(
  args: unknown,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { folderId, folderPath, minGroupSize = 2, maxGroups = 25, foldOverflow = false, dryRun = false } =
    autoCategorizeSchema.parse(args);
  await ensureRoots();

  // 定位目标文件夹（folderId 优先，其次 folderPath，再其次本轮聚焦文件夹，最后书签栏）
  let pid: string | undefined;
  if (folderId) {
    pid = await assertFolder(folderId);
  } else if (folderPath) {
    pid = await findFolderByPath(folderPath);
    if (!pid) throw new Error(`找不到文件夹：${folderPath}，可用 list_all_folders 查看现有路径`);
  } else {
    // 不传目标时落到用户眼前那个文件夹，而不是书签栏根：
    // 在根上按域名建一堆文件夹，正是"整理完反而更乱"的来源。
    pid = await assertFolder(undefined, ctx?.focusFolderId);
  }
  const children = await chrome.bookmarks.getChildren(pid);
  // 只处理直接子书签（URL 节点）；已有子文件夹跳过，避免破坏既有结构
  const bookmarks = children.filter((n) => n.url);
  if (bookmarks.length < 2) {
    return {
      result: JSON.stringify({
        // 提前返回也要带上 dryRun 标记：调用方用 dryRun 预览时应能一眼看出"什么都没做"
        ...(dryRun ? { dryRun: true } : {}),
        total: bookmarks.length,
        created: 0,
        moved: 0,
        note: bookmarks.length === 0 ? '该文件夹没有直接书签，无需分类。' : '书签不足 2 条，无需分类。',
      }),
    };
  }

  // 注册域聚类
  const groups = new Map<string, { domain: string; ids: string[] }>();
  let unparseable = 0;
  for (const b of bookmarks) {
    /*
     * 非网页书签直接跳过——与 `auto-organize.ts` 的同名判断保持一致。
     *
     * 那个 helper 用的是 `new URL(...).hostname`，而 `chrome://settings` 的 hostname
     * 就是 `settings`、`chrome://extensions` 是 `extensions`，`chrome-extension://<id>/…`
     * 更是一长串扩展 id。不过这道闸就会把它们当成「站点」建出同名文件夹，
     * 把用户的设置页书签搬进一个叫「settings」的文件夹里。
     */
    if (!/^https?:\/\//i.test(b.url ?? '')) {
      unparseable++;
      continue;
    }
    const domain = registrableDomain(b.url ?? '');
    if (!domain) {
      unparseable++;
      continue;
    }
    const g = groups.get(domain) ?? { domain, ids: [] };
    g.ids.push(b.id);
    groups.set(domain, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.ids.length - a.ids.length);
  // 达到 minGroupSize 才算「组」；取数量前 maxGroups 名
  const big = sorted.filter((g) => g.ids.length >= minGroupSize);
  const picked = big.slice(0, maxGroups);
  const overflow = foldOverflow ? big.slice(maxGroups) : [];
  const overflowIds = overflow.flatMap((g) => g.ids);
  const uncategorized = bookmarks.length - picked.reduce((a, g) => a + g.ids.length, 0) - overflowIds.length;

  // 预览：先把「会建哪些文件夹、各放多少条」摊开，不创建、不移动、不产生撤销点
  if (dryRun) {
    return {
      result: JSON.stringify({
        dryRun: true,
        total: bookmarks.length,
        toCreate: picked.length + (overflowIds.length > 0 ? 1 : 0),
        toMove: picked.reduce((a, g) => a + g.ids.length, 0) + overflowIds.length,
        uncategorized,
        groups: picked.map((g) => ({ name: g.domain, count: g.ids.length })),
        overflow: foldOverflow && overflow.length > 0 ? overflow.map((g) => ({ name: g.domain, count: g.ids.length })) : [],
        note: `计划创建 ${picked.length + (overflowIds.length > 0 ? 1 : 0)} 个文件夹、移动 ${picked.reduce((a, g) => a + g.ids.length, 0) + overflowIds.length} 条书签，${uncategorized} 条留在原地（数量不足或无法解析域名）。这是预览，没有创建任何文件夹、也没有移动书签；确认后再调用一次（dryRun=false）即可执行。`,
      }),
    };
  }

  // 建文件夹 + 移动（并发池 10：同一目标文件夹顺序无关，Chrome API 内部串行化；
  // 万条书签从逐条串行 ~50s 降到 ~5s；组粒度上报进度）
  //
  // 埋点：这一批**不逐条记日志**，只在整个批次结束后记一条 moveBatch（见 undo/types.ts）。
  // 并发 worker 各自读到的 fromIndex 来自正在被同伴修改的兄弟列表，那组下标不构成
  // 任何一致的串行历史；逐条记录会让「撤销自动分类」后的顺序错乱（5000 节点规模测试实测）。
  // 顺带收益：少掉每条一次 getChildren，批次本身也更快。
  const sourceOrder = children.map((c) => c.id); // children 在函数开头已取，是批次开始前的完整子序
  const movedIds: string[] = [];
  let created = 0;
  let moved = 0;
  try {
    const moveGroup = async (folderId: string, ids: string[]) => {
      let cursor = 0;
      const workers = Array.from({ length: Math.min(10, ids.length) }, async () => {
        while (cursor < ids.length) {
          throwIfAborted();
          const id = ids[cursor++]!;
          await chrome.bookmarks.move(id, { parentId: folderId });
          movedIds.push(id);
          moved++;
        }
      });
      await Promise.all(workers);
    };
    for (let i = 0; i < picked.length; i++) {
      throwIfAborted();
      const g = picked[i]!;
      const folder = await jCreate({ parentId: pid, title: g.domain });
      created++;
      await moveGroup(folder.id, g.ids);
      onProgress?.(`正在归类 ${i + 1}/${picked.length}：${g.domain}（${g.ids.length} 条）`);
    }
    if (overflowIds.length > 0) {
      const folder = await jCreate({ parentId: pid, title: '其他' });
      created++;
      await moveGroup(folder.id, overflowIds);
      onProgress?.(`已把 ${overflow.length} 个小众分类并入「其他」文件夹`);
    }
  } catch (e) {
    // 部分失败不整体回滚：已完成的分类保留，错误如实上报。
    // 已移动的部分照样记日志，撤销才能把用户带回操作前。
    recordMoveBatch({ fromParentId: pid, ids: movedIds, order: sourceOrder, title: '自动分类' });
    throw new Error(
      `分类执行中断：${e instanceof Error ? e.message : String(e)}（已创建 ${created} 个文件夹，已移动 ${moved} 条书签）`,
    );
  }
  recordMoveBatch({ fromParentId: pid, ids: movedIds, order: sourceOrder, title: '自动分类' });

  return {
    result: JSON.stringify({
      total: bookmarks.length,
      created,
      moved,
      uncategorized,
      groups: picked.map((g) => ({ name: g.domain, count: g.ids.length })),
      note: `已按域名自动分类：创建 ${created} 个分类文件夹，移动 ${moved} 条书签，剩余 ${uncategorized} 条留在原地（数量不足或无法解析域名）${overflowIds.length > 0 ? `，${overflow.length} 个溢出分组并入「其他」` : ''}。`,
    }),
  };
}

const cleanupSweepSchema = z.object({
  // 目标文件夹：folderId / folderPath 二选一，都不传则用书签栏
  folderId: z.string().optional(),
  folderPath: z.string().optional(),
  // 只处理该年份以前（1月1日 0 点前）添加的书签；不传则处理全部
  beforeYear: z.number().int().min(1900).max(2100).optional(),
  // 保留哪些类型：root=仅主页面（默认）；page=主页面+浅层栏目页
  keepOnly: z.enum(['root', 'page']).optional(),
  // 是否实测主页面候选的存活（默认 true；false 时只按类型过滤）
  checkReachable: z.boolean().optional(),
  // 是否递归子文件夹（默认 true：只删书签本身，不删文件夹）
  recursive: z.boolean().optional(),
  // 本次处理的书签数量上限（大批量分页：第一页返回 remaining 后用 offset 继续）
  limit: z.number().int().min(1).max(1000).optional(),
  // 跳过前 N 条（按 dateAdded 升序的稳定顺序），配合 limit 分页
  offset: z.number().int().min(0).optional(),
  // 只出计划、不生成提议也不删除（建议先预览）
  dryRun: z.boolean().optional(),
});

/**
 * 【一键清理】扫描→分类→存活检测→批量提交删除提议，一次调用完成。
 * 面向「只保留主页面且可访问」类任务：工具内部遍历全量书签（无需模型分页拉取），
 * 按类型 + 收藏年份过滤，对保留候选实测存活，其余全部生成删除提议（带具体理由）。
 * 提议走删除安全通道：仍需用户在界面确认后才真正删除。
 */
async function cleanupSweep(
  args: unknown,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
): Promise<ToolOutput> {
  /** 取消检查：抛出去交给 executeTool 的 catch，agent 据此把这一步记为错误 */
  const throwIfAborted = () => {
    if (signal?.aborted) throw new Error('已取消，这一步没有执行完');
  };
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const {
    folderId,
    folderPath,
    beforeYear,
    keepOnly = 'root',
    checkReachable = true,
    recursive = true,
    limit = 1000,
    offset = 0,
    dryRun = false,
  } = cleanupSweepSchema.parse(args);
  await ensureRoots();

  /*
   * 定位目标文件夹。
   *
   * 这里刻意**不**用 focusFolderId 兜底：cleanup_sweep 只扫描、不建东西，
   * 而"扫描整个书签库"是用户点「智能扫描清理」时的明确预期。
   * 把默认范围悄悄收窄成"当前文件夹"反而会漏掉真正该清的条目。
   */
  let pid: string | undefined;
  if (folderId) {
    pid = await assertFolder(folderId);
  } else if (folderPath) {
    pid = await findFolderByPath(folderPath);
    if (!pid) throw new Error(`找不到文件夹：${folderPath}，可用 list_all_folders 查看现有路径`);
  } else {
    pid = await assertFolder(undefined);
  }

  // 遍历收集全部书签节点（递归时只删书签本身，文件夹保留）
  const collected: chrome.bookmarks.BookmarkTreeNode[] = [];
  const walk = async (folderId: string) => {
    throwIfAborted();
    const children = await chrome.bookmarks.getChildren(folderId);
    for (const c of children) {
      if (c.url) collected.push(c);
      else if (recursive) await walk(c.id);
    }
  };
  await walk(pid);
  throwIfAborted();

  // 年份过滤（dateAdded 为毫秒时间戳；beforeYear=2026 → 2026-01-01 0:00 之前）
  const cutoff = beforeYear !== undefined ? Date.UTC(beforeYear, 0, 1) : 0;
  const inScope = cutoff > 0 ? collected.filter((n) => (n.dateAdded ?? 0) > 0 && n.dateAdded! < cutoff) : collected;
  // 稳定顺序（dateAdded 升序 + id 兜底），保证分页 offset 语义一致
  const sorted = [...inScope].sort(
    (a, b) => (a.dateAdded ?? 0) - (b.dateAdded ?? 0) || a.id.localeCompare(b.id),
  );
  const page = sorted.slice(offset, offset + limit);

  // 启发式分类
  const classified = page.map((n) => ({ node: n, cls: classifyOneUrl(n.url ?? '') }));
  // 保留候选：类型满足 keepOnly
  const keptByType = classified.filter((c) => {
    if (keepOnly === 'root') return c.cls.type === 'root';
    return c.cls.type === 'root' || c.cls.type === 'page';
  });

  // 存活检测（并发池，仅检测保留候选）
  let reachable = new Set<string>();
  const deadMain: { id: string; title: string; reason: string; parentId?: string }[] = [];
  if (checkReachable && keptByType.length > 0) {
    const results: Record<string, unknown>[] = new Array(keptByType.length);
    let cursor = 0;
    let done = 0;
    let lastReport = 0;
    const workers = Array.from({ length: Math.min(20, keptByType.length) }, async () => {
      while (cursor < keptByType.length) {
        // 存活检测是这里最慢的一段（每个 URL 一次网络往返），必须能被取消
        throwIfAborted();
        const i = cursor++;
        results[i] = await checkOneUrl(keptByType[i]!.node.url ?? '');
        done++;
        // 进度节流
        const now = Date.now();
        if (onProgress && (now - lastReport > 250 || done === keptByType.length)) {
          lastReport = now;
          onProgress(`正在检测主页面存活 ${done}/${keptByType.length}…`);
        }
      }
    });
    await Promise.all(workers);
    const keptSet = new Set<string>();
    let skippedKeep = 0;
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const item = keptByType[i]!;
      if (r.status === 'ok' || r.status === 'denied') {
        keptSet.add(item.node.id);
      } else if (r.status === 'skipped') {
        // 非 http(s)（chrome:// 等）：无法检测 ≠ 失效，保守保留
        keptSet.add(item.node.id);
        skippedKeep++;
      } else {
        // 主页面失效（404/超时/连接失败）→ 纳入删除
        const code = typeof r.code === 'number' ? `HTTP ${r.code}` : (r.status === 'timeout' ? '连接超时' : String(r.message ?? r.status));
        deadMain.push({
          id: item.node.id,
          title: item.node.title || item.node.url || '(未命名)',
          reason: `主页面失效（${code}）`,
          parentId: item.node.parentId,
        });
      }
    }
    reachable = keptSet;
    if (skippedKeep > 0 && onProgress) onProgress(`有 ${skippedKeep} 个非 http(s) 主页面无法检测，已保守保留`);
  } else if (!checkReachable) {
    reachable = new Set(keptByType.map((c) => c.node.id));
  }

  // 删除模式：auto = "无需确认"（直接执行删除）；confirm = 生成待确认提议（默认）
  const mode = await getDeleteMode();
  // 删除目标：子页面/深层页（按类型） + 失效主页面
  const targets: { id: string; title: string; reason: string; parentId?: string }[] = [];
  for (const c of classified) {
    if (reachable.has(c.node.id)) continue;
    if (deadMain.some((d) => d.id === c.node.id)) continue; // 已加入失效主页面
    const title = c.node.title || c.node.url || '(未命名)';
    targets.push({
      id: c.node.id,
      title,
      parentId: c.node.parentId,
      reason:
        c.cls.type === 'deep'
          ? '深层子页面（文章/文档页）'
          : c.cls.type === 'sub'
            ? '子页面'
            : c.cls.type === 'unknown'
              ? 'URL 格式无效'
              : '页面类型不符合保留要求',
    });
  }
  for (const d of deadMain) targets.push({ id: d.id, title: d.title, reason: d.reason, parentId: d.parentId });

  const remaining = sorted.length - (offset + page.length);
  const byType = classified.reduce<Record<string, number>>((acc, c) => {
    acc[c.cls.type] = (acc[c.cls.type] ?? 0) + 1;
    return acc;
  }, {});

  // 预览：把「会删哪些、为什么」先摊开，不生成提议、不删除、不产生撤销点。
  // 存活检测是只读的，照常执行——计划的价值正来自它包含实测结果。
  if (dryRun) {
    return {
      result: JSON.stringify({
        dryRun: true,
        total: collected.length,
        inScope: inScope.length,
        processed: page.length,
        offset,
        remaining: remaining > 0 ? remaining : undefined,
        byType,
        keptReachable: reachable.size,
        toDelete: targets.length,
        sample: targets.slice(0, 20).map((t) => ({ id: t.id, title: t.title, reason: t.reason })),
        note:
          targets.length === 0
            ? `已扫描 ${page.length} 条${beforeYear !== undefined ? `（${beforeYear} 年前添加）` : ''}：没有需要清理的书签。`
            : `已扫描 ${page.length} 条${beforeYear !== undefined ? `（${beforeYear} 年前添加）` : ''}：保留 ${reachable.size} 条，计划删除 ${targets.length} 条（子页面/失效主页面）。这是预览，没有生成任何删除提议、也没有改动书签；确认后再调用一次（dryRun=false）即可执行。`,
      }),
    };
  }

  const deletions: DeletionProposal[] = [];
  let autoDeleted = 0;
  let autoFailed = 0;
  if (mode === 'auto' && targets.length > 0) {
    // 删除前先给每个会失去子项的父目录拍一次"动手前完整子序"：
    // 下面是 10 路并发删除，逐条下标/锚点都无法可靠还原顺序，撤销要靠这些检查点。
    for (const p of new Set(targets.map((t) => t.parentId).filter((x): x is string => !!x))) {
      await ensureOrderCheckpoint(p);
    }
    // 「无需确认」模式：直接删除（并发池 10，失败重试一次），生成 executed 卡片供回显
    const retryDelete = async (id: string) => {
      try {
        await jRemove(id);
        return true;
      } catch {
        try {
          await jRemove(id);
          return true;
        } catch {
          return false;
        }
      }
    };
    let cursor = 0;
    let done = 0;
    const workers = Array.from({ length: Math.min(10, targets.length) }, async () => {
      while (cursor < targets.length) {
        const t = targets[cursor++]!;
        const ok = await retryDelete(t.id);
        done++;
        if (ok) {
          autoDeleted++;
          deletions.push({
            id: uid(),
            bookmarkId: t.id,
            title: t.title,
            reason: t.reason,
            status: 'executed',
            createdAt: Date.now(),
          });
        } else {
          autoFailed++;
        }
        if (onProgress && (done % 50 === 0 || done === targets.length)) {
          onProgress(`正在删除 ${done}/${targets.length}…`);
        }
      }
    });
    await Promise.all(workers);
  } else {
    // 确认模式：全部生成待确认提议
    for (const t of targets) {
      throwIfAborted();
      deletions.push({
        id: uid(),
        bookmarkId: t.id,
        title: t.title,
        reason: t.reason,
        status: 'pending',
        createdAt: Date.now(),
      });
    }
  }

  return {
    result: JSON.stringify({
      total: collected.length,
      inScope: inScope.length,
      processed: page.length,
      offset,
      remaining: remaining > 0 ? remaining : undefined,
      byType,
      keptReachable: reachable.size,
      toDelete: targets.length,
      submitted: deletions.length,
      deleted: autoDeleted,
      failed: autoFailed,
      note:
        mode === 'auto'
          ? `已扫描 ${page.length} 条${beforeYear !== undefined ? `（${beforeYear} 年前添加）` : ''}：保留可访问主页面 ${reachable.size} 条，其余 ${targets.length} 条（子页面/失效主页面）已按「无需确认」模式直接删除（成功 ${autoDeleted} 条${autoFailed > 0 ? `，失败 ${autoFailed} 条` : ''}）。${remaining > 0 ? `本轮已处理 ${offset + page.length}/${sorted.length} 条，剩余 ${remaining} 条请用 offset=${offset + page.length} 继续处理。` : ''}`
          : `已扫描 ${page.length} 条${beforeYear !== undefined ? `（${beforeYear} 年前添加）` : ''}：保留可访问主页面 ${reachable.size} 条，其余 ${targets.length} 条（子页面/失效主页面）已提交删除提议，等待你在界面确认。${remaining > 0 ? `本轮已处理 ${offset + page.length}/${sorted.length} 条，剩余 ${remaining} 条请用 offset=${offset + page.length} 继续处理。` : ''}`,
    }),
    deletions,
  };
}

/** 单 URL 存活检测：HEAD 优先，405/501 降级 GET，默认 8 秒超时（可调） */
async function checkOneUrl(raw: string, timeoutMs = 8_000): Promise<Record<string, unknown>> {
  let url: string;
  try {
    url = new URL(raw).toString();
  } catch {
    return { url: raw, status: 'error', message: 'URL 格式无效' };
  }
  // 非 http(s) 链接（chrome:// / file:// / javascript: 等）无法用 fetch 检测，
  // 直接标记 skipped 而不是误判为"死链"
  if (!/^https?:/i.test(url)) {
    return { url, status: 'skipped', message: '非 http(s) 链接，跳过检测' };
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
    if (res.status === 405 || res.status === 501) {
      res = await fetch(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal });
    }
    if (res.status >= 200 && res.status < 400) return { url, status: 'ok', code: res.status };
    if (res.status === 401 || res.status === 403) return { url, status: 'denied', code: res.status };
    return { url, status: 'dead', code: res.status };
  } catch (e) {
    if (ctrl.signal.aborted) return { url, status: 'timeout', message: `连接超时（${Math.round(timeoutMs / 1000)} 秒）` };
    const msg = e instanceof Error ? e.message : String(e);
    return { url, status: 'error', message: `无法连接：${msg}` };
  } finally {
    clearTimeout(timeout);
  }
}

const statsSchema = z.object({});

async function stats(args: unknown): Promise<ToolOutput> {
  statsSchema.parse(args);
  await ensureRoots();
  const tree = await chrome.bookmarks.getTree();
  const roots = tree[0]?.children ?? [];

  let bookmarkCount = 0;
  let folderCount = 0;
  let emptyFolders = 0;
  let unusedTwoYears = 0;
  const perRoot: { root: string; bookmarks: number; folders: number }[] = [];

  const TWO_YEARS = 2 * 365 * 86_400_000;
  const now = Date.now();

  const walk = (node: chrome.bookmarks.BookmarkTreeNode, rootTitle: string) => {
    if (node.url) {
      bookmarkCount++;
      const lastUsed = node.dateLastUsed ?? 0;
      const added = node.dateAdded ?? 0;
      /*
       * 判据是「**从未打开**且添加超过 2 年」——不是「两年内没打开过」。
       *
       * 区别很实际：Chrome 的 dateLastUsed 只在书签被打开过时才写，
       * 导入的书签、从不同步的设备来的书签往往是 0。而"三年前打开过一次"
       * 的书签 dateLastUsed 有值，这个判据**不**会算它。
       *
       * 字段名原来叫「超过两年未访问」，名不副实——AI 会把错口径告诉用户
       * （"你有 800 条两年没访问"其实数的是"从未打开且够旧"）。
       * 已改成如实描述判据的名字。
       */
      if (lastUsed <= 0 && added > 0 && now - added > TWO_YEARS) unusedTwoYears++;
      return;
    }
    folderCount++;
    if ((node.children?.length ?? 0) === 0) emptyFolders++;
    for (const child of node.children ?? []) walk(child, rootTitle);
  };

  for (const root of roots) {
    const before = { bookmarks: bookmarkCount, folders: folderCount };
    // 直接 walk 根节点本身，确保「书签栏/其他书签」等根文件夹也被计入文件夹数
    walk(root, root.title || root.id);
    perRoot.push({
      root: root.title || root.id,
      bookmarks: bookmarkCount - before.bookmarks,
      folders: folderCount - before.folders,
    });
  }

  return {
    result: JSON.stringify({
      书签总数: bookmarkCount,
      文件夹总数: folderCount,
      空文件夹数: emptyFolders,
      从未打开且添加超过两年: unusedTwoYears,
      根目录分布: perRoot,
    }),
  };
}

const findDuplicatesSchema = z.object({ limit: z.number().int().min(1).max(500).optional() });

/** 查找重复书签（URL 归一化后相同的为一组，重复最多的在前） */
async function findDuplicates(args: unknown): Promise<ToolOutput> {
  const { limit = 50 } = findDuplicatesSchema.parse(args);
  await ensureRoots();
  const tree = await chrome.bookmarks.getTree();
  const byUrl = new Map<string, { id: string; title: string; url: string; parentId?: string }[]>();
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const n of nodes) {
      if (n.url) {
        const key = normalizeUrl(n.url);
        const arr = byUrl.get(key) ?? [];
        arr.push({ id: n.id, title: n.title || n.url, url: n.url, parentId: n.parentId });
        byUrl.set(key, arr);
      }
      if (n.children) walk(n.children);
    }
  };
  walk(tree[0]?.children ?? []);
  const dupes = [...byUrl.entries()]
    .filter(([, arr]) => arr.length > 1)
    .sort((a, b) => b[1].length - a[1].length);
  const items = dupes.slice(0, limit).map(([url, arr]) => ({
    url,
    count: arr.length,
    bookmarks: arr.map((b) => ({ id: b.id, title: b.title })),
  }));
  const omitted = dupes.length - items.length;
  return {
    result: JSON.stringify({
      total: dupes.length,
      shown: items.length,
      ...(omitted > 0
        ? {
            omittedGroups: omitted,
            /*
             * `total` 与 `shown` 不一致时必须解释，否则模型看到两个对不上的数
             * 只会自由发挥。它可能据此断言"只有 50 组重复"（漏掉后面 150 组），
             * 也可能反复用同一个 limit 重试。
             */
            note: `共发现 ${dupes.length} 组重复，本次按数量降序只返回前 ${items.length} 组，另有 ${omitted} 组未列出（limit 默认 50）。如需看完请调大 limit 再查一次。`,
          }
        : { note: '重复组按数量降序；如需清理请用 propose_deletions 提交删除提议（保留其中一个）。' }),
      items,
    }),
  };
}

const dedupeSchema = z.object({
  // 只在这些文件夹里查重（不传 = 全库）
  folderIds: z.array(z.string()).max(50).optional(),
  // 最多处理多少组（默认 100，防止一次提交上千条提议）
  limit: z.number().int().min(1).max(500).optional(),
  // 只出计划、不动任何东西（也不产生提议）
  dryRun: z.boolean().optional(),
});

/**
 * 一键去重：确定性地产出「每组留哪条、删哪些」的计划，并按既有安全闸门执行。
 *
 * 与 find_duplicates 的分工：后者只报告，清理要靠模型把 id 抄进 propose_deletions（易错且费 token）；
 * 这里把「保留谁」固化成可解释规则（见 dedupe.ts），dryRun=true 时只出计划、不落盘。
 */
async function dedupeBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { folderIds, limit = 100, dryRun = false } = dedupeSchema.parse(args);
  await ensureRoots();
  const tree = await chrome.bookmarks.getTree();
  const scope = folderIds?.length
    ? await Promise.all(
        folderIds.map((id) => chrome.bookmarks.getSubTree(id).then((n) => n[0]).catch(() => undefined)),
      )
    : tree;
  const roots = scope.filter((n): n is chrome.bookmarks.BookmarkTreeNode => !!n);
  const groups = buildDuplicateGroups(roots as unknown as DupeNode[]).slice(0, limit);

  const plans = groups.map((g) => {
    const { keep, remove, reason } = pickDuplicateKeeper(g.items);
    return { key: g.key, keep, remove, reason };
  });
  const toRemove = plans.flatMap((p) => p.remove);

  if (dryRun || toRemove.length === 0) {
    return {
      result: JSON.stringify({
        dryRun: true,
        groups: plans.length,
        duplicates: toRemove.length,
        sample: plans.slice(0, 20).map((p) => ({
          url: p.key,
          keep: { id: p.keep.id, title: p.keep.title },
          why: p.reason,
          remove: p.remove.map((r) => ({ id: r.id, title: r.title })),
        })),
        note:
          plans.length === 0
            ? '没有发现重复书签（按归一化 URL 判重：忽略片段、查询参数、www 与尾斜杠；http/https 视为不同）。'
            : `发现 ${plans.length} 组重复，计划删除 ${toRemove.length} 条、每组保留 1 条（保留规则：自定义标题优先 → 最近使用 → 最早收藏 → 按 id 稳定排序）。这是预览，没有改动任何书签；确认后再调用一次（dryRun=false）即可执行。`,
      }),
    };
  }

  const mode = await getDeleteMode();
  const deletions: DeletionProposal[] = [];
  let executed = 0;
  if (mode === 'auto') {
    for (const r of toRemove) {
      /*
       * 取消检查放在 try **外面**：里面的 catch 会把取消错误也当成"单条失败"吞掉，
       * 那样取消后它会继续删剩下的书签——比不取消还糟。
       */
      throwIfAborted();
      try {
        await jRemove(r.id);
        executed++;
        deletions.push({
          id: uid(),
          bookmarkId: r.id,
          title: r.title || r.url || '(未命名)',
          url: r.url,
          reason: `重复书签（保留「${plans.find((p) => p.remove.includes(r))!.keep.title || r.url}」）`,
          status: 'executed',
          createdAt: Date.now(),
        });
      } catch {
        // 单条失败不中断，也不进提议（避免 UI 显示成待确认）
      }
    }
  } else {
    for (const p of plans) {
      for (const r of p.remove) {
        throwIfAborted();
        deletions.push({
          id: uid(),
          bookmarkId: r.id,
          title: r.title || r.url || '(未命名)',
          url: r.url,
          reason: `重复书签（保留「${p.keep.title || p.keep.url}」：${p.reason}）`,
          status: 'pending',
          createdAt: Date.now(),
        });
      }
    }
  }

  return {
    result: JSON.stringify({
      dryRun: false,
      mode,
      groups: plans.length,
      duplicates: toRemove.length,
      executed,
      submitted: deletions.length,
      sample: plans.slice(0, 10).map((p) => ({
        url: p.key,
        keep: p.keep.title,
        why: p.reason,
        remove: p.remove.length,
      })),
      note:
        mode === 'auto'
          ? `已删除 ${executed} 条重复书签（每组保留 1 条，可一键撤销）。`
          : `已提交 ${deletions.length} 条删除提议，等你在界面确认（每组保留 1 条）。`,
    }),
    deletions,
  };
}

const sortFolderSchema = z.object({
  parentId: z.string(),
  by: z.enum(['title', 'url', 'dateAdded', 'dateLastUsed']).optional(),
});

/** 对文件夹内子项排序（文件夹置顶 + 按指定字段；直接改写真实顺序） */
async function sortFolder(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { parentId, by = 'title' } = sortFolderSchema.parse(args);
  const pid = await assertFolder(parentId);
  const children = await chrome.bookmarks.getChildren(pid);
  if (children.length <= 1) {
    return { result: JSON.stringify({ folder: pid, by, sorted: children.length, note: '子项不足，无需排序。' }) };
  }
  const sorted = [...children].sort((a, b) => {
    // 文件夹置顶：`a.url ? 1 : 0` 让"没有 url 的文件夹"取 0、书签取 1，
    // 相减为负 → 文件夹排在前面。写成 `(b.url…) - (a.url…)` 会把书签顶到最前（与注释相反的静默反向）。
    const folderDiff = (a.url ? 1 : 0) - (b.url ? 1 : 0);
    if (folderDiff !== 0) return folderDiff;
    switch (by) {
      case 'title':
        return (a.title || '').localeCompare(b.title || '', 'zh', { numeric: true });
      case 'url':
        return (a.url || '').localeCompare(b.url || '');
      case 'dateAdded':
        return (a.dateAdded ?? 0) - (b.dateAdded ?? 0);
      case 'dateLastUsed':
        return (b.dateLastUsed ?? 0) - (a.dateLastUsed ?? 0);
      default:
        return 0;
    }
  });
  for (let i = 0; i < sorted.length; i++) {
    throwIfAborted(i > 0 ? `已重排 ${i}/${sorted.length} 项` : undefined);
    const item = sorted[i]!;
    await jMove(item.id, { parentId: pid, index: i });
  }
  return {
    result: JSON.stringify({ folder: pid, by, sorted: sorted.length, note: '已按' + by + '排序并写入真实顺序。' }),
  };
}

const listAllFoldersSchema = z.object({
  // 返回条数上限（默认 200：文件夹很多时结果会被截断，分页取全）
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});

 /** 列出全部文件夹（id + 完整路径 + 递归书签数），一次 getTree 完成——Agent 找目标文件夹时避免逐层递归 */
 async function listAllFolders(args: unknown): Promise<ToolOutput> {
   const { limit = 200, offset = 0 } = listAllFoldersSchema.parse(args);
   await ensureRoots();
   const tree = await chrome.bookmarks.getTree();
   const { roots, tallies } = summarizeRoots(tree);
   const folders: {
     id: string;
     title: string;
     path: string;
     /** 直接子项数（旧字段，兼容） */
     count: number;
     /** 递归书签数：这个分类下面实际有多少条书签 */
     bookmarks: number;
     /** 递归子文件夹数（不含自己） */
     folders: number;
     root: string;
   }[] = [];
   const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], chain: string[]) => {
     for (const n of nodes) {
       if (n.url) continue;
       const title = n.title || '(未命名)';
       const path = [...chain, title].join(' > ');
       const tally = tallies.get(n.id) ?? { bookmarks: 0, folders: 1 };
       folders.push({
         id: n.id,
         title,
         path,
         count: n.children?.length ?? 0,
         bookmarks: tally.bookmarks,
         folders: Math.max(0, tally.folders - 1),
         root: chain[0] ?? title,
       });
       walk(n.children ?? [], [...chain, title]);
     }
   };
   walk(tree[0]?.children ?? [], []);
   const page = folders.slice(offset, offset + limit);
   const hasMore = offset + page.length < folders.length;
   return {
     result: JSON.stringify({
       total: folders.length,
       shown: page.length,
       offset,
       nextOffset: hasMore ? offset + page.length : undefined,
       hasMore,
       // 先给根分布：模型必须看到「书签栏 ≠ 全库」，再决定整理范围
       roots,
       note: hasMore
         ? `文件夹共 ${folders.length} 个，本批显示 ${page.length} 个（用 offset=${offset + page.length} 获取下一批）。`
         : undefined,
       folders: page,
     }),
   };
 }

const listEmptySchema = z.object({});

/** 列出所有空文件夹（含完整路径与统计）——清理场景：Agent 据此提议删除空文件夹 */
async function listEmptyFolders(args: unknown): Promise<ToolOutput> {
  listEmptySchema.parse(args);
  await ensureRoots();
  const tree = await chrome.bookmarks.getTree();
  const folders: { id: string; title: string; path: string }[] = [];
  const totalFolders = { n: 0 };
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], chain: string[]) => {
    for (const n of nodes) {
      if (n.url) continue; // 书签不是文件夹
      totalFolders.n++;
      const title = n.title || '(未命名)';
      const path = [...chain, title].join(' > ');
      if ((n.children?.length ?? 0) === 0) folders.push({ id: n.id, title, path });
      walk(n.children ?? [], [...chain, title]);
    }
  };
  walk(tree[0]?.children ?? [], []);
  return {
    result: JSON.stringify({
      total: folders.length,
      totalFolders: totalFolders.n,
      folders,
      note: folders.length > 0 ? '可用 propose_deletions 提议删除这些空文件夹。' : '没有空文件夹。',
    }),
  };
}

const moveBookmarksSchema = z.object({
  ids: z.array(z.string()).min(1).max(50),
  parentId: z.string(),
  index: z.number().int().min(0).optional(),
});

/** 批量移动书签/文件夹到目标文件夹（一次调用替代多轮 move_bookmark） */
async function moveBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const { ids, parentId, index } = moveBookmarksSchema.parse(args);
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  await ensureRoots();
  const pid = await assertFolder(parentId);
  const failures: { id: string; error: string }[] = [];
  // 指定 index 时按「逆序」逐个移动到目标位置：
  // 后移动的先占位，先移动的依次插到 index，最终顺序与 ids 一致（正序移动会倒置）
  const ordered = [...ids];
  if (index !== undefined) ordered.reverse();
  let doneCount = 0;
  for (const id of ordered) {
    /*
     * 取消检查放在每条**之前**：已移动的那些已经由 jMove 记进撤销点，
     * 中断后用户仍能撤销已移动的部分——不需要额外的补偿逻辑。
     * 但必须**说清已经移了多少**，否则用户看到「已取消」以为一条都没动。
     */
    throwIfAborted(doneCount > 0 ? `已移动 ${doneCount}/${ordered.length} 项` : undefined);
    try {
      if (isRoot(id)) throw new Error('浏览器根文件夹不可移动');
      // 文件夹批量移动同样校验循环嵌套（与 move_bookmark 一致，给出中文错误而非 Chrome 英文报错）
      const node = (await chrome.bookmarks.get(id).catch(() => []))[0];
      if (node && !node.url) await assertNoCycle(id, pid);
      await jMove(id, { parentId: pid, ...(index !== undefined ? { index } : {}) });
      doneCount++;
      // 批量移动也要有进度：既让 UI 显示到第几项，也重置 executeTool 的空闲超时
      if (doneCount === 1 || doneCount % 5 === 0 || doneCount === ordered.length) {
        onProgress?.(`已移动 ${doneCount}/${ordered.length}`);
      }
    } catch (e) {
      failures.push({ id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return {
    result: JSON.stringify({
      moved: ids.length - failures.length,
      failed: failures.length,
      failures,
      note:
        failures.length === 0
          ? `已移动 ${ids.length} 项到目标文件夹。`
          : `${failures.length} 项移动失败（${failures.map((f) => f.error).join('；')}）。`,
    }),
  };
}

const copyBookmarkSchema = z.object({
  bookmarkId: z.string(),
  parentId: z.string(),
  title: z.string().optional(),
});

/** 复制书签/文件夹（深拷贝）到目标文件夹 */
async function copyBookmark(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, parentId, title } = copyBookmarkSchema.parse(args);
  const pid = await assertFolder(parentId);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  const created = await copyNodeDeep(node, pid);
  // 重命名失败**不能**谎报标题：副本其实已经建出来了（不能抹掉这个事实），
  // 但它仍是原标题。原先 `.catch(() => {})` 吞掉失败后照样回报请求的标题，
  // 于是模型和用户都会以为改名成功。
  let reportedTitle = node.title || '(未命名)';
  let renamed: boolean | undefined;
  let note: string | undefined;
  if (title && node.url) {
    try {
      await jUpdate(created, { title });
      reportedTitle = title;
      renamed = true;
    } catch (e) {
      renamed = false;
      note = `副本已创建，但重命名失败（保留原标题）：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return {
    result: JSON.stringify({
      copied: created,
      title: reportedTitle,
      ...(renamed !== undefined ? { renamed } : {}),
      ...(note ? { note } : {}),
    }),
  };
}

const submitPlanSchema = z.object({
  /** 整轮打算执行的写操作；tool 必须是已注册的写类工具名 */
  steps: z
    .array(
      z.object({
        tool: z.string(),
        summary: z.string().optional(),
        count: z.number().int().min(0).optional(),
      }),
    )
    .min(1)
    .max(50),
});

/**
 * 【声明计划】只记录整轮意图，**不产生任何副作用**。
 * 用途：开启「执行前先看计划」时，先把整轮要做的写操作一次说清，
 * 让用户**一次确认覆盖整轮**，而不是每个工具回次都问一遍。
 * 安全边界不在这里：未声明到的写操作仍然会逐个请求确认（见 agent 的计划闸门）。
 */
async function submitPlan(args: unknown): Promise<ToolOutput> {
  const { steps } = submitPlanSchema.parse(args);
  const names = steps.map((s) => s.tool);
  return {
    result: JSON.stringify({
      declared: steps.length,
      tools: names,
      note: '计划已登记。用户确认后，本轮的这些写操作会依次执行；未在计划里的写操作仍会单独请求确认。',
    }),
  };
}

const openBookmarkSchema = z.object({
  bookmarkId: z.string(),
  background: z.boolean().optional(),
});

/** 打开书签（新标签页；background=true 时后台打开） */
async function openBookmark(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, background = false } = openBookmarkSchema.parse(args);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node?.url) throw new Error('目标不是可打开的书签');
  await chrome.tabs.create({ url: node.url, active: !background });
  return { result: JSON.stringify({ opened: node.title || node.url }) };
}

const openBookmarksSchema = z.object({
  ids: z.array(z.string()).min(1).max(20),
  background: z.boolean().optional(),
});

/** 批量打开书签（去重；最多 20 个，避免刷爆标签页） */
async function openBookmarks(args: unknown): Promise<ToolOutput> {
  const { ids, background = false } = openBookmarksSchema.parse(args);
  const unique = [...new Set(ids)];
  const opened: string[] = [];
  for (const id of unique) {
    const nodes = await chrome.bookmarks.get(id).catch(() => []);
    const node = nodes[0];
    if (!node?.url) continue;
    try {
      await chrome.tabs.create({ url: node.url, active: !background });
      opened.push(node.title || node.url);
    } catch {
      // 单个标签页创建失败（如被浏览器拦截）只计成功数，不虚报 opened
    }
  }
  return {
    result: JSON.stringify({
      requested: unique.length,
      opened: opened.length,
      titles: opened.slice(0, 10),
      note: opened.length > 0 ? `已打开 ${opened.length} 个标签页。` : '没有可打开的书签。',
    }),
  };
}

/** 按路径查找文件夹 id（如"书签栏 > 技术 > AI"）；找不到返回 undefined */
async function findFolderByPath(path: string): Promise<string | undefined> {
  const tree = await chrome.bookmarks.getTree();
  const parts = path
    .split('>')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], depth: number): string | undefined => {
    for (const n of nodes) {
      if ((n.title || '(未命名)') !== parts[depth]) continue;
      if (depth === parts.length - 1) return n.id;
      if (n.children) {
        const hit = walk(n.children, depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return walk(tree[0]?.children ?? [], 0);
}

const getFolderContentSchema = z.object({
  folderId: z.string().optional(),
  folderPath: z.string().optional(),
  // 每层书签上限；默认 100（结构预览不是全量导出）
  limit: z.number().int().min(1).max(2000).optional(),
  // 递归深度（1=只看子项，2=含孙级）；默认 1，避免一次展开整个书签库
  depth: z.number().int().min(1).max(3).optional(),
});

/**
 * 查看文件夹完整结构（支持路径定位，Agent 规划整理时先摸清结构）。
 *
 * 为什么必须先估体积再返回：190 条书签 × 2 层展开 ≈ 12 万字符，
 * 超过 agent 层 80k 的兜底截断后变成半截 JSON，模型会把它读成“工具坏了”，
 * 转而逐个子文件夹 list_bookmarks——7 轮里有一半烧在这里。
 * 结构预览不是全量导出：超过预算就退成**逐文件夹摘要**（保留 id/标题/递归数），
 * 并明确说“要看书签明细请对某个子文件夹再查”。返回的始终是合法 JSON。
 */
async function getFolderContent(args: unknown): Promise<ToolOutput> {
  const { folderId, folderPath, limit = 100, depth = 1 } = getFolderContentSchema.parse(args);
  let pid = folderId;
  if (!pid) {
    if (!folderPath) throw new Error('需要 folderId 或 folderPath 之一（路径示例："书签栏 > 技术"）');
    pid = await findFolderByPath(folderPath);
    if (!pid) throw new Error(`找不到文件夹：${folderPath}，可用 list_all_folders 查看现有路径`);
  }
  await assertFolder(pid);
  const useLimit = Math.min(limit, 2000);

  /*
   * 必须用 getSubTree，不能用 get：`chrome.bookmarks.get()` 只保证返回节点本身，
   * 不保证带 children（Chrome 文档：get 返回的节点可能没有 children 字段）。
   * 真实库上表现为 AI 工具大类返回 {"total":0}，模型于是认定“没有子项”，
   * 转而逐个 list_bookmarks 扫 10 个子类——白烧 8 轮，也不会想到 scope:"deep"。
   */
  const nodes = await chrome.bookmarks.getSubTree(pid).catch(() => []);
  const root = nodes[0];
  if (!root) throw new Error(`文件夹不存在（id: ${pid}）`);

  const serialize = (n: chrome.bookmarks.BookmarkTreeNode, d: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      id: n.id,
      title: n.title,
      folder: !n.url,
      ...(n.url ? { url: n.url } : {}),
    };
    if (n.children) {
      out.count = n.children.length;
      if (d < depth) {
        const sliced = n.children.slice(0, useLimit);
        out.children = sliced.map((c) => serialize(c, d + 1));
        if (n.children.length > useLimit) out.truncated = true;
      }
    }
    return out;
  };

  const directFolders = (root.children ?? []).filter((c) => !c.url);
  const directBookmarks = (root.children ?? []).filter((c) => c.url);
  /*
   * 「整个大类都在子文件夹里」时，一次就把可提交的 deep plan 递到模型手上。
   *
   * 真实任务里模型看到 10 个子文件夹、0 条直接书签后，会逐个 list_bookmarks
   * 扫 10 遍（30 条错放项）再逐条 move_bookmarks——13 次读 + 10 次写，
   * 而且绕过了暂存确认。它并不是不会整理，而是「deep 会重建哪 10 个分类、
   * 每条书签归哪组」需要它自己拼，拼不动就退回最熟的单条移动。
   *
   * 这里按**现有子文件夹名**分组给出 plan：组织语义与用户当前结构一致，
   * 应用时同名分类会被合并（见 applyBatch），不会堆出「大模型 (2)」。
   * 只在大类确实“书签都在子层”且规模可控时给；否则仍只返回结构摘要。
   */
  const planLimit = 500;
  const planFolders = 40;
  let organizePlan:
    | { scope: 'deep'; folderId: string; plan: { folder: string; bookmarkIds: string[] }[]; note: string }
    | undefined;
  if (directFolders.length > 0 && directBookmarks.length === 0 && directFolders.length <= planFolders) {
    const groups: { folder: string; bookmarkIds: string[] }[] = [];
    let totalBookmarks = 0;
    let tooBig = false;
    for (const folder of directFolders) {
      const ids: string[] = [];
      const walk = (n: chrome.bookmarks.BookmarkTreeNode) => {
        if (n.url) {
          if (ids.length < planLimit) ids.push(n.id);
          totalBookmarks += 1;
          return;
        }
        for (const c of n.children ?? []) walk(c);
      };
      walk(folder);
      if (ids.length > 0) groups.push({ folder: folder.title || '(未命名)', bookmarkIds: ids });
    }
    if (totalBookmarks > planLimit || groups.some((g) => g.bookmarkIds.length >= planLimit)) tooBig = true;
    if (!tooBig && groups.length > 0) {
      organizePlan = {
        scope: 'deep',
        folderId: pid,
        plan: groups,
        note:
          `这是按现有子分类归组的骨架，不是最终答案。用户要整理这一整类时，` +
          `先用它拿到每条书签的 id；如果某条书签的标题/URL 明显属于另一个子类（错放），` +
          `把它从原组挪到正确的组名，再调用 ` +
          `organize_folder(folderId="${pid}", scope="deep", plan=...) 进暂存区，` +
          `用户在「整理记录」确认后才落位；应用时同名分类会合并，不会重复建文件夹。` +
          `已经整齐的子类不要为了“有事可做”而重复搬动；只被要求“看看结构”时不要提交。`,
      };
    }
  }

  const out = {
    id: pid,
    title: root.title,
    path: await resolvePath(pid),
    total: (root.children ?? []).length,
    tree: serialize(root, 0),
    ...(organizePlan ? { organizePlan } : {}),
  };
  const MAX_CONTENT_CHARS = 55_000;
  const encodedOut = JSON.stringify(out);
  // 调试：真实大库/测试里能确认走的是摘要还是全量
  if (encodedOut.length <= MAX_CONTENT_CHARS) return { result: encodedOut };

  /*
   * 超预算：保留顶层结构，把过大的子树压成摘要。
   * 不是按字符硬切——那样模型会拿到半个对象；这里是按**完整子项**退化。
   */
  const summarize = (n: chrome.bookmarks.BookmarkTreeNode): Record<string, unknown> => ({
    id: n.id,
    title: n.title,
    folder: !n.url,
    ...(n.url ? { url: n.url } : {}),
    count: (n.children ?? []).length,
    // 文件夹的 bookmarks 是**递归**书签数（子层已折叠，模型靠它判断要不要深入）
    bookmarks: countBookmarks(n),
  });
  const compact = {
    ...out,
    tree: {
      id: pid,
      title: root.title,
      folder: true,
      count: (root.children ?? []).length,
      children: (root.children ?? []).slice(0, useLimit).map((c) =>
        c.url ? summarize(c) : { ...summarize(c), children: undefined, collapsed: true },
      ),
      collapsedReason: '结构过大：子层已压成摘要。要看某个子文件夹的明细，用 folderId 对它单独查询。',
    },
    note: `结果过长：只展开顶层，子文件夹已压成摘要（递归书签数）。对具体子文件夹再调用 get_folder_content 或用 list_bookmarks 取明细。`,
  };
  return { result: JSON.stringify(compact) };
}

/** 递归书签数（结构摘要用；不含文件夹自身） */
function countBookmarks(n: chrome.bookmarks.BookmarkTreeNode): number {
  if (n.url) return 1;
  let total = 0;
  for (const c of n.children ?? []) total += countBookmarks(c);
  return total;
}

const exportSchema = z.object({
  scope: z.enum(['all', 'folder']).default('all'),
  folderId: z.string().optional(),
  folderPath: z.string().optional(),
  format: z.enum(['markdown', 'json']).default('markdown'),
  // 每批条数（分页用）；大清单（千条级）请配合 offset 分批获取
  maxItems: z.number().int().min(1).max(5000).optional(),
  offset: z.number().int().min(0).optional(),
  // 是否在每行附带书签 id（后续需要 propose_deletions / move 等按 id 操作时开启）
  includeId: z.boolean().optional(),
});

/**
 * 导出书签清单（扁平化：每行一个书签，含完整 url；支持 offset/maxItems 分页）。
 * includeId=true 时每行附 id（供后续 propose_deletions / move 等按 id 操作，避免二次拉取）。
 * 大清单模型一次看不完时，按返回的 nextOffset 继续取下一批。
 */
async function exportBookmarks(args: unknown): Promise<ToolOutput> {
  const { scope, folderId, folderPath, format, maxItems = 500, offset = 0, includeId = false } =
    exportSchema.parse(args);
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0];

  let rootTitle = '全部书签';
  let source: chrome.bookmarks.BookmarkTreeNode[];
  if (scope === 'folder') {
    let pid = folderId;
    if (!pid && folderPath) pid = await findFolderByPath(folderPath);
    if (!pid) throw new Error('需要 folderId 或 folderPath（导出指定文件夹时）');
    // 必须用 getSubTree 才能拿到子节点（get 只返回单个节点，无 children）
    const sub = await chrome.bookmarks.getSubTree(pid).catch(() => []);
    const branch = sub[0];
    if (!branch) throw new Error(`文件夹不存在（id: ${pid}）`);
    rootTitle = branch.title || '(未命名)';
    source = branch.children ?? [];
  } else {
    source = root?.children ?? [];
  }

  // 扁平化收集全部书签（url 必须完整——模型据此判断主页面/子页面/死链；
  // dateAdded 转日期——模型据此筛选"某年以前收藏"）
  const flat: { title: string; url: string; date: string; id: string }[] = [];
  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const n of nodes) {
      if (n.url) {
        flat.push({
          title: n.title || n.url,
          url: n.url,
          date: formatIsoDate(n.dateAdded),
          id: n.id,
        });
      }
      if (n.children) walk(n.children);
    }
  };
  walk(source);

  const total = flat.length;
  const page = flat.slice(offset, offset + maxItems);
  const hasMore = offset + page.length < total;
  const content =
    format === 'markdown'
      ? page
          .map(
            (b) =>
              // 链接目标用尖括号包裹：URL 含 () 等字符（如维基百科消歧义页）时 Markdown 链接不会断裂
              `- [${b.title.replace(/[[\]]/g, '')}](<${b.url}>)${b.date ? ` · ${b.date}` : ''}${includeId ? ` (id: ${b.id})` : ''}`,
          )
          .join('\n')
      : JSON.stringify({
          folder: rootTitle,
          offset,
          total,
          items: page.map((b) => (includeId ? b : { title: b.title, url: b.url, date: b.date })),
        });

  return {
    result: JSON.stringify({
      format,
      scope,
      folder: rootTitle,
      total,
      offset,
      returned: page.length,
      hasMore,
      nextOffset: hasMore ? offset + page.length : undefined,
      note: `共 ${total} 条书签，本批返回 ${page.length} 条${hasMore ? `，还有 ${total - offset - page.length} 条（用 offset=${offset + page.length} 获取下一批）` : '（已全部返回）'}。`,
      content,
    }),
  };
}

const mergeSchema = z.object({
  sourceId: z.string(),
  targetId: z.string(),
});

/**
 * 合并文件夹：把 source 的全部子项移入 target（保持相对顺序）。
 * source 清空后自动提议删除空文件夹（走确认机制，不直接删）。
 */
async function mergeFolders(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { sourceId, targetId } = mergeSchema.parse(args);
  await ensureRoots();
  if (sourceId === targetId) throw new Error('源文件夹与目标文件夹相同');
  if (isRoot(sourceId) || isRoot(targetId)) throw new Error('浏览器根文件夹不可合并');

  const [s, t] = await Promise.all([
    chrome.bookmarks.get(sourceId).then((n) => n[0]).catch(() => undefined),
    chrome.bookmarks.get(targetId).then((n) => n[0]).catch(() => undefined),
  ]);
  if (!s) throw new Error(`源文件夹不存在（id: ${sourceId}）`);
  if (!t) throw new Error(`目标文件夹不存在（id: ${targetId}）`);
  if (s.url || t.url) throw new Error('合并的双方都必须是文件夹');

  await assertNoCycle(sourceId, targetId);

  const children = await chrome.bookmarks.getChildren(sourceId);
  let moved = 0;
  let moveFailed = 0;
  for (const child of children) {
    throwIfAborted(moved > 0 ? `已移动 ${moved}/${children.length} 项` : undefined);
    // 逐个追加到 target 末尾，保持相对顺序
    try {
      await jMove(child.id, { parentId: targetId });
      moved++;
    } catch {
      // 单条移动失败不阻断整体，但要如实计数（原先吞错后仍 moved++ 会虚报成功数）
      moveFailed++;
    }
  }

  const after = await chrome.bookmarks.getChildren(sourceId);
  const sourceEmpty = after.length === 0;
  const deletions: DeletionProposal[] = sourceEmpty
    ? [
        {
          id: uid(),
          bookmarkId: sourceId,
          title: s.title || '(未命名)',
          reason: `内容已合并到「${t.title || '(未命名)'}」，源文件夹已空`,
          status: 'pending',
          createdAt: Date.now(),
        },
      ]
    : [];

  return {
    result: JSON.stringify({
      moved,
      sourceEmpty,
      target: t.title || '(未命名)',
      note: sourceEmpty
        ? `已移动 ${moved} 项到「${t.title || '(未命名)'}」，源文件夹已空，已提议删除空文件夹等待确认。`
        : `已移动 ${moved} 项到「${t.title || '(未命名)'}」${moveFailed > 0 ? `，${moveFailed} 项移动失败` : ''}。`,
    }),
    deletions,
  };
}

/** 深拷贝节点到目标文件夹（文件夹递归复制全部子项），返回新节点 id */
export async function copyNodeDeep(
  node: chrome.bookmarks.BookmarkTreeNode,
  parentId: string,
  index?: number,
  depth = 0,
): Promise<string> {
  if (depth > 64) {
    throw new Error('复制节点嵌套层级超过 64 层，可能存在递归异常');
  }
  if (node.url) {
    const created = await jCreate({ parentId, title: node.title, url: node.url, index });
    return created.id;
  }
  const folder = await jCreate({ parentId, title: node.title, index });
  for (const child of node.children ?? []) {
    await copyNodeDeep(child, folder.id, undefined, depth + 1);
  }
  return folder.id;
}

const proposeSchema = z.object({
  // 上限 1000：清理大库时一次可提议上千条（提议载荷走独立通道，不占模型上下文）
  items: z.array(z.object({ bookmarkId: z.string(), reason: z.string().min(1).max(200) })).min(1).max(1000),
});

/** 读取删除执行模式（confirm=需确认 / auto=自动执行） */
export async function getDeleteMode(): Promise<'confirm' | 'auto'> {
  try {
    const data = await chrome.storage.local.get(CONFIG_STORAGE_KEY);
    const cfg = data[CONFIG_STORAGE_KEY] as { deleteMode?: 'confirm' | 'auto' } | undefined;
    return cfg?.deleteMode ?? 'confirm';
  } catch {
    return 'confirm';
  }
}

/** 删除安全机制：默认只生成提议；"无需确认"模式下自动执行 */
async function proposeDeletions(
  args: unknown,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { items } = proposeSchema.parse(args);
  await ensureRoots();
  /*
   * 外部调用（MCP/CLI/Skills）一律按 confirm 处理，忽略用户的「无需确认」设置：
   * 那个设置授权的是聊天里的 Agent，不是本机上任何一个拿到 token 的进程。
   * 忽略而不是报错——提议本身仍然有价值，用户照常在界面里一键确认。
   */
  const mode = ctx?.external ? 'confirm' : await getDeleteMode();
  const deletions: DeletionProposal[] = [];
  let executed = 0;
  let failed = 0;
  if (mode === 'auto') {
    // 同上：顺序删除，检查点属于纵深防御（逐条 index 兜底已足够）
    const parents = new Set<string>();
    for (const item of items) {
      throwIfAborted();
      const nodes = await chrome.bookmarks.get(item.bookmarkId).catch(() => []);
      const pid = nodes[0]?.parentId;
      if (pid) parents.add(pid);
    }
    for (const p of parents) await ensureOrderCheckpoint(p);
  }
  let proposedDone = 0;
  for (const item of items) {
    throwIfAborted(proposedDone > 0 ? `已处理 ${proposedDone}/${items.length} 条` : undefined);
    proposedDone++; // 自增放在检查点之后：下面的 continue 也算处理过
    const nodes = await chrome.bookmarks.get(item.bookmarkId).catch(() => []);
    const node = nodes[0];
    if (!node) continue; // 已被删除的跳过
    if (isRoot(node.id)) continue; // 根文件夹不可删
    if (mode === 'auto') {
      // 无需确认模式：直接执行删除
      try {
        if (node.url) await jRemove(node.id);
        else await jRemove(node.id, { tree: true });
        executed++;
        deletions.push({
          id: uid(),
          bookmarkId: node.id,
          title: node.title || node.url || '(未命名)',
          url: node.url,
          reason: item.reason,
          status: 'executed',
          createdAt: Date.now(),
        });
      } catch {
        failed++;
      }
      continue;
    }
    deletions.push({
      id: uid(),
      bookmarkId: node.id,
      title: node.title || node.url || '(未命名)',
      url: node.url,
      reason: item.reason,
      status: 'pending',
      createdAt: Date.now(),
    });
  }
  const note =
    mode === 'auto'
      ? `已自动删除 ${executed} 项${failed > 0 ? `，${failed} 项失败` : ''}（当前为"无需确认"模式）。`
      : '删除提议已提交，等待用户在界面确认后才真正删除。请提醒用户查看界面中的待确认卡片。';
  return {
    result: JSON.stringify({ submitted: deletions.length, skipped: items.length - deletions.length, note }),
    deletions,
  };
}

const deleteAllSchema = z.object({
  reason: z.string().min(1).max(200).optional(),
});

/**
 * 删除全部书签（清空书签栏 / 其他书签 / 移动设备 的所有子项，根文件夹保留）。
 * 默认模式下生成"删除全部"提议等待用户确认；"无需确认"模式下直接执行。
 */
async function deleteAllBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
  const throwIfAborted = makeAbortCheck(signal);
  // 入口先检查一次：早退分支都在主循环之前，不在这里查就等于那些分支里取消无效。
  throwIfAborted();
  const { reason } = deleteAllSchema.parse(args);
  await ensureRoots();
  const tree = await chrome.bookmarks.getTree();
  const roots = tree[0]?.children ?? [];
  // 收集所有根下的直接子项（递归子树由 removeTree 处理）
  const targets: { id: string; title: string; url?: string; parentId?: string }[] = [];
  for (const root of roots) {
    throwIfAborted();
    for (const child of root.children ?? []) {
      targets.push({
        id: child.id,
        title: child.title || child.url || '(未命名)',
        url: child.url,
        parentId: child.parentId,
      });
    }
  }
  if (targets.length === 0) {
    return { result: JSON.stringify({ deleted: 0, note: '书签库已经是空的，无需删除。' }) };
  }

  const mode = await getDeleteMode();
  if (mode === 'auto') {
    // 删除前给每个会失去子项的父目录拍一次"动手前完整子序"。
    // 这里是**顺序**删除，逐条 index 兜底其实就能还原正确顺序（逆序回放 + 状态不变式）；
    // 检查点是纵深防御：与 cleanup_sweep 走同一套还原语义，避免以后改成并发时静默失准。
    for (const p of new Set(targets.map((t) => t.parentId).filter((x): x is string => !!x))) {
      await ensureOrderCheckpoint(p);
    }
    let ok = 0;
    let fail = 0;
    for (const t of targets) {
      try {
        if (t.url) await jRemove(t.id);
        else await jRemove(t.id, { tree: true });
        ok++;
      } catch {
        fail++;
      }
    }
    return {
      result: JSON.stringify({
        deleted: ok,
        failed: fail,
        note: `已自动删除全部 ${ok} 项书签（当前为"无需确认"模式）。`,
      }),
    };
  }

  // 确认模式：生成一条"删除全部"提议
  const proposal: DeletionProposal = {
    id: uid(),
    bookmarkId: 'markai:all', // 特殊标记：执行时清空所有根
    title: `全部书签（${targets.length} 项）`,
    reason: reason || 'Agent 请求删除全部书签',
    status: 'pending',
    createdAt: Date.now(),
    all: true,
  };
  return {
    result: JSON.stringify({
      submitted: 1,
      note: `已提交"删除全部书签（${targets.length} 项）"提议，等待用户在界面确认后才执行。请提醒用户查看待确认卡片。`,
    }),
    deletions: [proposal],
  };
}

const rememberSchema = z.object({
  content: z.string().min(1, '记忆内容不能为空'),
  category: z.enum(['preference', 'rule', 'habit', 'custom']).optional(),
});

async function rememberTool(args: unknown): Promise<ToolOutput> {
  const { content, category } = rememberSchema.parse(args);
  const item = await addMemoryItem(content, category ?? 'preference');
  return {
    result: JSON.stringify({
      success: true,
      message: `已成功记录到长期记忆库`,
      item: {
        id: item.id,
        content: item.content,
        category: item.category,
      },
    }),
  };
}

const recallMemoriesSchema = z.object({
  query: z.string().optional(),
});

async function recallMemoriesTool(args: unknown): Promise<ToolOutput> {
  const { query } = recallMemoriesSchema.parse(args);
  const all = await getMemories();
  const matched = query ? searchMemories(query, all) : all;
  return {
    result: JSON.stringify({
      total: matched.length,
      memories: matched.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        enabled: m.enabled,
      })),
    }),
  };
}

const forgetMemorySchema = z.object({
  id: z.string().optional(),
  query: z.string().optional(),
});

async function forgetMemoryTool(args: unknown): Promise<ToolOutput> {
  const { id, query } = forgetMemorySchema.parse(args);
  const all = await getMemories();
  let targetId: string | undefined = id;
  // query 命中多条时，必须把"还有几条"如实回给模型——否则它只会删第一条，
  // 然后向用户报告"已忘掉"，而其余几条仍在生效（用户下次收藏同站点书签时又会照旧）。
  const matched = !id && query ? searchMemories(query, all) : [];
  if (!targetId && query) {
    targetId = matched[0]?.id;
  }

  if (!targetId) {
    return {
      result: JSON.stringify({
        success: false,
        message: '未找到匹配的记忆项（请提供具体 id 或更准确的 query）',
      }),
    };
  }

  const target = all.find((m) => m.id === targetId);
  const ok = await deleteMemoryItem(targetId);
  const remaining = matched.filter((m) => m.id !== targetId);
  return {
    result: JSON.stringify({
      success: ok,
      deleted: target?.content ?? targetId,
      ...(remaining.length > 0
        ? {
            remainingCount: remaining.length,
            remainingIds: remaining.map((m) => m.id),
            remaining: remaining.map((m) => m.content),
            /*
             * 这句话是给**模型**看的：它得知道只删了一条，剩下几条还在。
             * 没有它时，用户说「把所有关于 GitHub 的记忆都忘掉」，
             * 模型删一条就汇报"已忘掉"——而其余几条下次照样生效。
             */
            note: `query「${query}」匹配到 ${matched.length} 条记忆，本次只删除了第 1 条，还有 ${remaining.length} 条仍然有效。请逐条调用 forget_memory（用上面给出的 remainingIds）把它们也删掉，或先向用户说明还有几条、问清楚是否全删。`,
          }
        : {}),
      message: ok
        ? `已从长期记忆库删除：「${target?.content ?? targetId}」${remaining.length > 0 ? `（另有 ${remaining.length} 条相似记忆仍有效）` : ''}`
        : `删除失败，记忆项不存在`,
    }),
  };
}

/** ── 工具注册表与调度 ── */

interface ToolEntry {
  name: string;
  handler: (
    args: unknown,
    onProgress?: (text: string) => void,
    signal?: AbortSignal,
    ctx?: ToolContext,
  ) => Promise<ToolOutput>;
}

const TOOL_MAP: Record<string, ToolEntry> = {
  list_bookmarks: { name: 'list_bookmarks', handler: listBookmarks },
  search_bookmarks: { name: 'search_bookmarks', handler: searchBookmarks },
  get_recent_bookmarks: { name: 'get_recent_bookmarks', handler: getRecentBookmarks },
  get_folder_path: { name: 'get_folder_path', handler: getFolderPath },
  list_all_folders: { name: 'list_all_folders', handler: listAllFolders },
  list_empty_folders: { name: 'list_empty_folders', handler: listEmptyFolders },
  create_folder: { name: 'create_folder', handler: createFolder },
  create_bookmark: { name: 'create_bookmark', handler: createBookmark },
  create_bookmarks: { name: 'create_bookmarks', handler: createBookmarks },
  move_bookmark: { name: 'move_bookmark', handler: moveBookmark },
  move_bookmarks: { name: 'move_bookmarks', handler: moveBookmarks },
  copy_bookmark: { name: 'copy_bookmark', handler: copyBookmark },
  open_bookmark: { name: 'open_bookmark', handler: openBookmark },
  submit_plan: { name: 'submit_plan', handler: submitPlan },
  open_bookmarks: { name: 'open_bookmarks', handler: openBookmarks },
  get_folder_content: { name: 'get_folder_content', handler: getFolderContent },
  export_bookmarks: { name: 'export_bookmarks', handler: exportBookmarks },
  merge_folders: { name: 'merge_folders', handler: mergeFolders },
  rename_bookmark: { name: 'rename_bookmark', handler: renameBookmark },
  update_bookmark_url: { name: 'update_bookmark_url', handler: updateBookmarkUrl },
  check_urls: { name: 'check_urls', handler: checkUrls },
  check_urls_bulk: { name: 'check_urls_bulk', handler: checkUrlsBulk },
  classify_urls: { name: 'classify_urls', handler: classifyUrls },
  stage_organize: { name: 'stage_organize', handler: stageOrganize },
  organize_folder: { name: 'organize_folder', handler: organizeFolder },
  auto_categorize: { name: 'auto_categorize', handler: autoCategorize },
  cleanup_sweep: { name: 'cleanup_sweep', handler: cleanupSweep },
  stats: { name: 'stats', handler: stats },
  find_duplicates: { name: 'find_duplicates', handler: findDuplicates },
  dedupe_bookmarks: { name: 'dedupe_bookmarks', handler: dedupeBookmarks },
  sort_folder: { name: 'sort_folder', handler: sortFolder },
  propose_deletions: { name: 'propose_deletions', handler: proposeDeletions },
  delete_all_bookmarks: { name: 'delete_all_bookmarks', handler: deleteAllBookmarks },
  remember: { name: 'remember', handler: rememberTool },
  recall_memories: { name: 'recall_memories', handler: recallMemoriesTool },
  forget_memory: { name: 'forget_memory', handler: forgetMemoryTool },
};

/**
 * 已实现工具的名字集合。
 *
 * 导出来给契约测试用：`TOOL_DEFINITIONS` 里声明了但这里没有的工具，
 * 模型看得见、会调用，然后执行器抛「未知工具」——用户在聊天里看到一次莫名报错。
 * 这种"声明了但没实现"的漂移必须有测试守着。
 */
export const IMPLEMENTED_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(TOOL_MAP));

/** 智能参数规范化：容忍模型传参时常见的类型微差（字符串布尔、字符串数字、单字符串转数组等） */
function normalizeToolArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const obj = { ...(args as Record<string, unknown>) };

  // 1. 布尔字段自动矫正字符串 "true"/"false"
  const boolKeys = ['dryRun', 'background', 'recursive', 'checkReachable', 'foldOverflow', 'includeId'];
  for (const k of boolKeys) {
    if (k in obj && typeof obj[k] === 'string') {
      const v = (obj[k] as string).trim().toLowerCase();
      if (v === 'true') obj[k] = true;
      else if (v === 'false') obj[k] = false;
    }
  }

  // 2. 整数字段自动矫正数字字符串 "10" -> 10
  const numKeys = ['limit', 'count', 'offset', 'maxItems', 'depth', 'beforeYear', 'minGroupSize', 'maxGroups', 'days', 'index'];
  for (const k of numKeys) {
    if (k in obj && typeof obj[k] === 'string') {
      const v = Number((obj[k] as string).trim());
      if (!Number.isNaN(v)) obj[k] = Math.round(v);
    }
  }

  // 3. 数组字段自动矫正单字符串包裹
  const arrKeys = ['ids', 'urls', 'folderIds'];
  for (const k of arrKeys) {
    if (k in obj && typeof obj[k] === 'string') {
      const str = (obj[k] as string).trim();
      if (str.includes(',')) {
        obj[k] = str.split(',').map((s) => s.trim()).filter(Boolean);
      } else if (str) {
        obj[k] = [str];
      }
    }
  }

  return obj;
}

/** 执行工具调用（args 为 JSON 字符串；onProgress 供长任务上报进度） */
/** 工具空闲超时：这么久没有进度就中止，避免 UI 永远停在「执行中」 */
const TOOL_IDLE_TIMEOUT_MS = 180_000;

export async function executeTool(
  name: string,
  argsJson: string,
  onProgress?: (text: string) => void,
  signal?: AbortSignal,
  ctx?: ToolContext,
): Promise<ToolOutput> {
  const entry = TOOL_MAP[name];
  if (!entry) throw new Error(`未知工具：${name}`);
  let rawArgs: unknown;
  try {
    rawArgs = argsJson ? JSON.parse(argsJson) : {};
  } catch {
    throw new Error('工具参数不是合法 JSON');
  }
  const args = normalizeToolArgs(rawArgs);
  /*
   * 把取消信号透传给工具，同时给每次调用加一道「空闲超时」。
   *
   * 以前 abort 只挡在工具之间：正在执行的长工具会一路跑完（cleanup_sweep 递归整棵树、
   * 再对候选并发做 HTTP 检测），用户点了停止，后台仍在烧网络；UI 则永远显示「执行中」。
   * 这里用**活动式**超时：每收到一次进度回调就重新计时，只有真的卡住才中止。
   */
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timedOut = false;
  let rejectTimeout: ((error: Error) => void) | null = null;
  const idle = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  /*
   * 计时器必须在工具返回后**彻底失效**，不能只 clearTimeout：
   * 并发工具的 worker 可能在 Promise.all 已经 reject（取消/超时）之后
   * 才走到进度回调，把 3 分钟定时器重新装上，进程/Service Worker 被吊住。
   * createIdleGuard 的 dispose 让后续 bump 变成空操作。
   */
  const guard = createIdleGuard(TOOL_IDLE_TIMEOUT_MS, () => {
    timedOut = true;
    ctrl.abort();
    rejectTimeout?.(new Error(`工具「${name}」超过 ${Math.round(TOOL_IDLE_TIMEOUT_MS / 60_000)} 分钟没有进度，已中止`));
  });
  try {
    const running = entry.handler(
      args,
      (text) => {
        guard.bump();
        onProgress?.(text);
      },
      ctrl.signal,
      ctx,
    );
    const result = await Promise.race([running, idle]);
    return result;
  } catch (e) {
    if (timedOut || guard.fired) throw new Error(`工具「${name}」长时间没有进度，已中止；可以缩小范围后重试。`);
    const raw =
      e instanceof z.ZodError
        ? `参数不合法：${e.issues.map((i) => i.message).join('；')}`
        : e instanceof Error
          ? e.message
          : String(e);
    const hint = toolFailureHint(raw);
    throw new Error(hint && !raw.includes('下一步：') ? `${raw}（下一步：${hint}）` : raw);
  } finally {
    guard.dispose();
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/** 把常见失败翻译成模型下一步能执行的动作（错误信息只说"错了"会诱发同样重试） */
function toolFailureHint(message: string): string | null {
  if (/参数不合法|参数不是合法 JSON/.test(message)) return '按工具 schema 检查必填项与类型后重试';
  if (/父文件夹不存在|找不到文件夹|文件夹不存在/.test(message)) return '先用 list_all_folders / get_folder_path 查真实 folderId';
  if (/书签不存在/.test(message)) return '先用 search_bookmarks / list_bookmarks 查真实书签 id';
  // 这条必须排在泛化的“不是文件夹”之前，否则会被 parentId 提示吞掉
  if (/不是文件夹.*的直接子书签/.test(message)) return '书签在子文件夹里时改用 organize_folder 的 scope:"deep"；先 get_folder_content 看结构再提交 plan';
  if (/不是文件夹/.test(message)) return 'parentId 必须是文件夹 id，不是书签 id';
  if (/循环嵌套/.test(message)) return '目标不能是自身或自己的子孙文件夹';
  if (/暂存区已在设置中关闭/.test(message)) return '改为直接整理（不要传 staging:true），或让用户在设置里开启暂存';
  if (/未知工具/.test(message)) return '只能调用工具定义里存在的工具';
  return null;
}

/** 判断工具是否可能修改书签（用于 UI 触发书签树刷新） */
export const MUTATING_TOOLS = new Set([
  'create_folder',
  'create_bookmark',
  'move_bookmark',
  'move_bookmarks',
  'copy_bookmark',
  'rename_bookmark',
  'update_bookmark_url',
  'sort_folder',
  'merge_folders',
  'propose_deletions',
  'delete_all_bookmarks',
  'stage_organize',
  'organize_folder',
  'auto_categorize',
  'cleanup_sweep',
]);

/** 工具显示信息（UI chip 图标与中文名） */
export const TOOL_META: Record<string, { label: string }> = {
  list_bookmarks: { label: '查看书签' },
  search_bookmarks: { label: '搜索书签' },
  get_recent_bookmarks: { label: '最近书签' },
  get_folder_path: { label: '解析路径' },
  list_all_folders: { label: '列出文件夹' },
  list_empty_folders: { label: '空文件夹' },
  create_folder: { label: '新建文件夹' },
  create_bookmark: { label: '新建书签' },
  create_bookmarks: { label: '批量新建' },
  move_bookmark: { label: '移动书签' },
  move_bookmarks: { label: '批量移动' },
  copy_bookmark: { label: '复制书签' },
  open_bookmark: { label: '打开书签' },
  submit_plan: { label: '声明计划' },
  open_bookmarks: { label: '批量打开' },
  get_folder_content: { label: '查看结构' },
  export_bookmarks: { label: '导出清单' },
  merge_folders: { label: '合并文件夹' },
  rename_bookmark: { label: '重命名' },
  update_bookmark_url: { label: '修改 URL' },
  check_urls: { label: '检测链接' },
  check_urls_bulk: { label: '批量检测' },
  classify_urls: { label: '分类 URL' },
  stage_organize: { label: '开整理暂存区' },
  organize_folder: { label: '一次整理' },
  auto_categorize: { label: '自动分类' },
  stats: { label: '统计' },
  find_duplicates: { label: '查找重复' },
  dedupe_bookmarks: { label: '一键去重' },
  sort_folder: { label: '排序' },
  propose_deletions: { label: '删除提议' },
  delete_all_bookmarks: { label: '删除全部' },
  cleanup_sweep: { label: '一键清理' },
  remember: { label: '记录记忆' },
  recall_memories: { label: '查询记忆' },
  forget_memory: { label: '遗忘记忆' },
};
