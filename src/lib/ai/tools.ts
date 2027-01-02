/**
 * ── Agent 工具执行器入口（仅在 background Service Worker 内直接调度） ──
 *
 * 本文件只保留工具注册表、参数规范化与超时/取消调度（executeTool）。
 * 具体工具实现按领域拆分在 ./tools/ 目录下；UI 只需要中文标签与写操作名单时，
 * 请直接从 ./tools/meta 引入，避免把执行器与 zod 打进前端包。
 */

import { createIdleGuard } from './idle-guard';
import { z } from 'zod';

import { checkUrls, checkUrlsBulk, cleanupSweep, dedupeBookmarks, deleteAllBookmarks, findDuplicates, proposeDeletions } from './tools/cleanup';
import type { ToolContext, ToolOutput } from './tools/context';
import { copyBookmark, createBookmark, createBookmarks, createFolder, mergeFolders, moveBookmark, moveBookmarks, openBookmark, openBookmarks, renameBookmark, sortFolder, submitPlan, updateBookmarkUrl } from './tools/crud';
import { forgetMemoryTool, recallMemoriesTool, rememberTool } from './tools/memory';
import { autoCategorize, classifyUrls, organizeFolder, stageOrganize } from './tools/organize';
import { exportBookmarks, getFolderContent, getFolderPath, getRecentBookmarks, listAllFolders, listBookmarks, listEmptyFolders, searchBookmarks, stats } from './tools/read';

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

export type { ToolContext, ToolOutput } from './tools/context';
export { assertFolder, assertNoCycle, ensureRoots, isRoot } from './tools/context';
export { classifyOneUrl } from './tools/organize';
export { copyNodeDeep } from './tools/crud';
export { getDeleteMode } from './tools/cleanup';
export { MUTATING_TOOLS, TOOL_META } from './tools/meta';
