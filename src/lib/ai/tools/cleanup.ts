/** 清理与去重工具：链接存活检测、批量扫描、查重、去重、删除提议与全部删除 */

import { CONFIG_STORAGE_KEY } from '@/stores/configStore';
import { type DeletionProposal } from '../types';
import { buildDuplicateGroups, normalizeUrl, pickDuplicateKeeper, type DupeNode } from '../dedupe';
import { ensureOrderCheckpoint } from '@/lib/undo/recorder';
import { jRemove } from '@/lib/undo/mutations';
import { uid } from '../../format';
import { z } from 'zod';

import type { ToolContext, ToolOutput } from './context';
import { assertFolder, ensureRoots, findFolderByPath, isRoot, makeAbortCheck } from './context';
import { classifyOneUrl } from './organize';

const checkUrlsSchema = z.object({
  // 宽松 schema：书签 URL 可能含未编码中文/空格，严格 .url() 会让整批失败；
  // 无效条目在工具内部跳过并计入 skipped
  urls: z.array(z.string()).min(1).max(50),
});

export async function checkUrls(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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
export async function checkUrlsBulk(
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
export async function cleanupSweep(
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

const findDuplicatesSchema = z.object({ limit: z.number().int().min(1).max(500).optional() });

/** 查找重复书签（URL 归一化后相同的为一组，重复最多的在前） */
export async function findDuplicates(args: unknown): Promise<ToolOutput> {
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
export async function dedupeBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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
export async function proposeDeletions(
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
export async function deleteAllBookmarks(args: unknown, onProgress?: (text: string) => void, signal?: AbortSignal): Promise<ToolOutput> {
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
