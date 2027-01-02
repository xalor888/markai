/** 只读查询工具：列表、搜索、最近收藏、路径、统计、文件夹结构与导出 */

import { buildEntriesFromRoots } from '@/lib/search/semantic/index';
import { formatIsoDate } from '../../format';
import { fuseSearch } from '@/lib/search/semantic/search';
import { z } from 'zod';

import type { ToolContext, ToolOutput } from './context';
import { assertFolder, countBookmarks, ensureRoots, findFolderByPath, getToolLimit, resolvePath, resolvePaths, serializeBookmark, summarizeRoots } from './context';

const listBookmarksSchema = z.object({
  parentId: z.string().optional(),
  // 路径定位（如"书签栏 > 技术"），与 parentId 二选一，优先用路径
  folderPath: z.string().optional(),
  // 返回条数上限：不传时用默认值 2000
  limit: z.number().int().min(1).max(2000).optional(),
  // 分页偏移：大文件夹（几千条）配合 limit 翻页取全量（返回 nextOffset/hasMore）
  offset: z.number().int().min(0).optional(),
});

export async function listBookmarks(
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

export async function searchBookmarks(args: unknown): Promise<ToolOutput> {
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

export async function getRecentBookmarks(args: unknown): Promise<ToolOutput> {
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

export async function getFolderPath(args: unknown): Promise<ToolOutput> {
  const { bookmarkId } = getPathSchema.parse(args);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  return { result: JSON.stringify({ id: bookmarkId, title: node.title, path: await resolvePath(bookmarkId), folder: !node.url }) };
}

const statsSchema = z.object({});

export async function stats(args: unknown): Promise<ToolOutput> {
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

const listAllFoldersSchema = z.object({
  // 返回条数上限（默认 200：文件夹很多时结果会被截断，分页取全）
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});

/** 列出全部文件夹（id + 完整路径 + 递归书签数），一次 getTree 完成——Agent 找目标文件夹时避免逐层递归 */
 export async function listAllFolders(args: unknown): Promise<ToolOutput> {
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
export async function listEmptyFolders(args: unknown): Promise<ToolOutput> {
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
export async function getFolderContent(args: unknown): Promise<ToolOutput> {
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
export async function exportBookmarks(args: unknown): Promise<ToolOutput> {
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
