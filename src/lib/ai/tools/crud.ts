/** 基础写操作与导航工具：新建、移动、重命名、改 URL、复制、排序、合并、打开与计划声明 */

import { type DeletionProposal } from '../types';
import { jCreate, jMove, jUpdate } from '@/lib/undo/mutations';
import { uid } from '../../format';
import { z } from 'zod';

import type { ToolContext, ToolOutput } from './context';
import { assertFolder, assertNoCycle, ensureRoots, findFolderByPath, isRoot, makeAbortCheck, resolvePath, serializeBookmark } from './context';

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

export async function createFolder(args: unknown, _onProgress?: (t: string) => void, _s?: AbortSignal, ctx?: ToolContext): Promise<ToolOutput> {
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

export async function createBookmark(args: unknown, _onProgress?: (t: string) => void, _s?: AbortSignal, ctx?: ToolContext): Promise<ToolOutput> {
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
export async function createBookmarks(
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

export async function moveBookmark(args: unknown): Promise<ToolOutput> {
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

export async function renameBookmark(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, title } = renameSchema.parse(args);
  await ensureRoots(); // 与其余工具一致：SW 重启后先初始化根集合，根防护才生效
  if (isRoot(bookmarkId)) throw new Error('浏览器根文件夹不可重命名');
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  if (!nodes[0]) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  const node = await jUpdate(bookmarkId, { title });
  return { result: JSON.stringify({ renamed: serializeBookmark(node), path: await resolvePath(node.id) }) };
}

const updateUrlSchema = z.object({ bookmarkId: z.string(), url: z.string().url() });

export async function updateBookmarkUrl(args: unknown): Promise<ToolOutput> {
  const { bookmarkId, url } = updateUrlSchema.parse(args);
  const nodes = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const node = nodes[0];
  if (!node) throw new Error(`书签不存在（id: ${bookmarkId}）`);
  if (!node.url) throw new Error('文件夹没有 URL，无法修改');
  const updated = await jUpdate(bookmarkId, { url });
  return { result: JSON.stringify({ updated: serializeBookmark(updated) }) };
}

const sortFolderSchema = z.object({
  parentId: z.string(),
  by: z.enum(['title', 'url', 'dateAdded', 'dateLastUsed']).optional(),
});

/** 对文件夹内子项排序（文件夹置顶 + 按指定字段；直接改写真实顺序） */
export async function sortFolder(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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

const moveBookmarksSchema = z.object({
  ids: z.array(z.string()).min(1).max(50),
  parentId: z.string(),
  index: z.number().int().min(0).optional(),
});

/** 批量移动书签/文件夹到目标文件夹（一次调用替代多轮 move_bookmark） */
export async function moveBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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
export async function copyBookmark(args: unknown): Promise<ToolOutput> {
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
export async function submitPlan(args: unknown): Promise<ToolOutput> {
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
export async function openBookmark(args: unknown): Promise<ToolOutput> {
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
export async function openBookmarks(args: unknown): Promise<ToolOutput> {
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

const mergeSchema = z.object({
  sourceId: z.string(),
  targetId: z.string(),
});

/**
 * 合并文件夹：把 source 的全部子项移入 target（保持相对顺序）。
 * source 清空后自动提议删除空文件夹（走确认机制，不直接删）。
 */
export async function mergeFolders(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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
