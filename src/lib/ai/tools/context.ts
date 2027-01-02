/** 工具执行共享上下文：结果类型、根保护、父级与循环校验、路径解析与通用序列化 */

import { type DeletionProposal } from '../types';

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
export function makeAbortCheck(signal?: AbortSignal): (progress?: string) => void {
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
export async function resolvePath(id: string): Promise<string> {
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
export async function resolvePaths(ids: string[]): Promise<Map<string, string>> {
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

export function summarizeRoots(tree: chrome.bookmarks.BookmarkTreeNode[]): {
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

export function serializeBookmark(n: chrome.bookmarks.BookmarkTreeNode): Record<string, unknown> {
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
export async function getToolLimit(): Promise<number> {
  return 2000;
}

/** 按路径查找文件夹 id（如"书签栏 > 技术 > AI"）；找不到返回 undefined */
export async function findFolderByPath(path: string): Promise<string | undefined> {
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

/** 递归书签数（结构摘要用；不含文件夹自身） */
export function countBookmarks(n: chrome.bookmarks.BookmarkTreeNode): number {
  if (n.url) return 1;
  let total = 0;
  for (const c of n.children ?? []) total += countBookmarks(c);
  return total;
}
