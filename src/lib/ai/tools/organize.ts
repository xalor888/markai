/** 整理与分类工具：URL 类型分类、暂存区、文件夹整理与域名自动归类 */

import { CONFIG_STORAGE_KEY } from '@/stores/configStore';
import { jCreate, jMove, recordMoveBatch } from '@/lib/undo/mutations';
import { registrableDomain } from '@/lib/bookmarks/domain';
import { rememberBatchOrigins, stageBatch } from '@/lib/ai/organize-staging';
import { resolveConfig } from '@/lib/providers';
import { z } from 'zod';

import type { ToolContext, ToolOutput } from './context';
import { assertFolder, ensureRoots, findFolderByPath, makeAbortCheck, resolvePath } from './context';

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
export async function classifyUrls(args: unknown): Promise<ToolOutput> {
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
export async function stageOrganize(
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
export async function organizeFolder(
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
export async function autoCategorize(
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
