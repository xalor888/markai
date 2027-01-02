/**
 * 操作日志的事务生命周期与持久化。
 *
 * 粒度：一个 Agent 轮次（runId = assistant messageId）= 一个撤销点。
 * MV3 下 Service Worker 随时可能被回收，所以撤销点必须落盘（chrome.storage.local），
 * 否则「撤销刚才那一步」会在 SW 重启后变成一个空承诺。
 */
import { UNDO_BUDGET_BYTES, describeUndoTrim, summarizeOps, trimPointsToBudget } from './journal';
import type { UndoNoticeKind, UndoOp, UndoPoint } from './types';
import { markRunIdsUnreversible } from '@/lib/ai/organize-log';

export const UNDO_STORAGE_KEY = 'markai.undo';
/**
 * 进行中事务的增量落盘键。
 *
 * 为什么需要它：`endUndoTransaction` 是唯一的落盘点，而 MV3 的 Service Worker 可能
 * 在轮次跑到一半时被回收（长任务，或用户关掉侧边栏导致保活心跳停止）。进程直接死掉时
 * `finally` 不会执行——已经改动的书签就会**没有任何撤销点**。抛异常是有覆盖的，
 * 丢的只有"进程被杀"这一种，而它恰好最难查。
 */
export const UNDO_PENDING_KEY = 'markai.undo.pending';
/**
 * 增量落盘的节奏：**按条数或时间取先到者**（见 PENDING_MAX_LAG_OPS 与 PENDING_THROTTLE_MS）。
 *
 * 每条都写太贵：快照是整份数组，n 条删除会产生 O(n²) 的写入量；纯按时间节流又会拉长
 * 被杀时的落后窗口。折中为"每 N 条或 250ms 落一次"，并把最坏落后上界如实写进恢复提示。
 */
/**
 * pending 快照最多落后几个操作。
 *
 * 落盘是节流的（「滞后 N 个操作」或「距上次写 250ms」，先到者触发一次批量写），
 * 进程在窗口内被杀时已生效但未落盘的操作不在 pending 里——残余风险由恢复时**如实告知**兜底。
 *
 * 为什么取 50 而不是 2：增量快照是整份数组重写的。阈值设成 2 时，批量移动 2000 条会触发
 * 1001 次全量快照写入、累计序列化约 100 万条操作（约 74MB JSON），收尾排空阻塞近 2 秒。
 * 调到 50 后 2000 次移动只做几十次批量快照写（写入次数与序列化量均降一个数量级以上），
 * 最坏情况恢复时落后的条数仍有确定上界（50），界面提示文案同步引用该常量，不说谎。
 */
const PENDING_MAX_LAG_OPS = 50;
const PENDING_THROTTLE_MS = 250;
/** 保留最近多少个撤销点（够用即可，避免无限增长） */
export const MAX_UNDO_POINTS = 10;

/** 进行中事务的落盘快照 */
interface PendingTransaction {
  runId: string;
  ops: UndoOp[];
  containsDelete: boolean;
  orderCheckpoints: { parentId: string; order: string[] }[];
  updatedAt: number;
  /**
   * 这个 runId 已终结（撤销点被消费过）——pending 是陈旧残留，**不得**再被提升。
   *
   * 为什么需要它：`terminalRunIds` 只有最近 50 条（MAX_TERMINAL_RUN_IDS）。
   * 一个 runId 被挤出那个窗口后，若它的 pending 又恰好残留（clearPending 失败过），
   * 且正式点也已掉出 10 步保留窗口，`recoverInterruptedTransaction` 的两道守卫
   * 就都不认它了——陈旧 pending 会被提升成一个**新的可回放撤销点**，
   * 用户可以对一个已经发生且已经撤销过的操作再撤一次（删除类会重复重建子树）。
   * 墓碑只占一个 key、不随轮次增长，所以没有上界问题。
   */
  terminal?: boolean;
}

interface ActiveTransaction {
  runId: string;
  ops: UndoOp[];
  containsDelete: boolean;
  /** 父目录顺序检查点（parentId → 动手前的完整子序） */
  orderCheckpoints: Map<string, string[]>;
}

let active: ActiveTransaction | null = null;

const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 开始记录一个轮次。上一轮若没正常收尾（异常/被打断），先落盘再开新的。 */
export async function beginUndoTransaction(runId: string): Promise<void> {
  if (active) await endUndoTransaction();
  cancelTrailingFlush();
  active = { runId, ops: [], containsDelete: false, orderCheckpoints: new Map() };
  pendingWrittenOps = 0;
  pendingWrittenAt = 0;
}

/**
 * 取一个父目录的"动手前完整子序"（每个父目录每轮只取一次）。
 *
 * **调用方必须在该父目录发生任何改动之前调用**，否则取到的就不是"操作前"状态了。
 * 这是并发批量删除能精确还原顺序的唯一依据：逐条下标在并发下不可靠，
 * 逐条的"位置锚点"也不可靠（抓取顺序 ≠ 记录顺序，实测栽过）。
 */
export async function ensureOrderCheckpoint(parentId: string): Promise<void> {
  if (!active || active.orderCheckpoints.has(parentId)) return;
  const children = await chrome.bookmarks.getChildren(parentId).catch(() => []);
  active.orderCheckpoints.set(
    parentId,
    children.map((c) => c.id),
  );
  await persistPending(true);
}

/** 当前事务已记录的检查点数（测试用） */
export function activeCheckpointCount(): number {
  return active?.orderCheckpoints.size ?? 0;
}

/** 当前是否有事务在记录（工具层据此决定是否埋点） */
export function isRecording(): boolean {
  return active !== null;
}

let pendingWrittenAt = 0;
/** 上次落盘时已记录的条数（用来判断"落后多少条"） */
let pendingWrittenOps = 0;
/** 被节流推迟的补写定时器 */
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 安排一次"尾随补写"。
 *
 * 为什么必须有它：节流只在**下一次记录**时才会重新评估，所以一轮操作停下来之后，
 * 最后几条会一直停在内存里。而 MV3 回收 SW 恰恰发生在**空闲**时（不再有事件），
 * 也就是说"停下来"正是最可能被杀的时刻——不加这个定时器，快照就恰好在那时是旧的。
 * 250ms 远小于 SW 的空闲回收阈值，所以补写有机会在被杀之前落地。
 */
function scheduleTrailingFlush(): void {
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    void persistPending(true);
  }, PENDING_THROTTLE_MS);
}

function cancelTrailingFlush(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

/**
 * pending 写入的**串行链**。
 *
 * 为什么需要：写入是 fire-and-forget 的异步操作，并发发起时"完成顺序"可能与"发起顺序"不一致，
 * 旧快照可能覆盖新快照（慢的旧写入最后落地 = 快照回退）。串行化之后落盘顺序 = 发起顺序。
 */
let pendingIo: Promise<void> = Promise.resolve();

function enqueuePendingWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = pendingIo.then(task, task);
  // 链上保留一个不会 reject 的版本，避免一次失败让后续写入全部短路
  pendingIo = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * 等到当前排队的写入**全部落定**（含等待期间新排入的）。
 *
 * 这是收尾/清空的把关机制：清掉 pending 之前先等干净，就不存在"清理之后才落地的写入"
 * 把它复活——连"进程恰好在此刻被杀"的窗口也一起关掉（补偿式写法在那个窗口里仍会留下快照）。
 */
async function drainPendingWrites(): Promise<void> {
  let seen: Promise<void>;
  do {
    seen = pendingIo;
    await seen;
  } while (seen !== pendingIo);
}

/** 把一个事务写成 pending 快照（快照副本，不依赖 storage 的克隆行为） */
async function savePendingFrom(tx: ActiveTransaction): Promise<boolean> {
  const snapshot: PendingTransaction = {
    runId: tx.runId,
    ops: structuredClone(tx.ops),
    containsDelete: tx.containsDelete,
    orderCheckpoints: [...tx.orderCheckpoints.entries()].map(([parentId, order]) => ({
      parentId,
      order: [...order],
    })),
    updatedAt: Date.now(),
  };
  return enqueuePendingWrite(async () => {
    try {
      await chrome.storage.local.set({ [UNDO_PENDING_KEY]: snapshot });
      return true;
    } catch {
      // 写不进 pending 不该影响书签操作本身（撤销点仍会在轮次结束时尝试落盘）
      return false;
    }
  });
}

/**
 * 把进行中的事务增量落盘（节流）。写的是**快照副本**——真实 storage 会结构化克隆，
 * 但这里不依赖那个行为，避免调用方后续改动数组影响到已写出的内容。
 *
 * 写入后会校验纪元：若期间事务已经结束/被清理，就补偿性删掉这次迟到写入。
 */
async function persistPending(force = false): Promise<void> {
  if (!active) return;
  const now = Date.now();
  const lagOps = active.ops.length - pendingWrittenOps;
  if (!force && lagOps < PENDING_MAX_LAG_OPS && now - pendingWrittenAt < PENDING_THROTTLE_MS) {
    // 本次跳过写入：安排尾随补写，保证"停下来"之后快照也能追上
    scheduleTrailingFlush();
    return;
  }
  cancelTrailingFlush();
  pendingWrittenAt = now;
  pendingWrittenOps = active.ops.length;
  const snapshot: PendingTransaction = {
    runId: active.runId,
    ops: structuredClone(active.ops),
    containsDelete: active.containsDelete,
    orderCheckpoints: [...active.orderCheckpoints.entries()].map(([parentId, order]) => ({
      parentId,
      order: [...order],
    })),
    updatedAt: now,
  };
  await enqueuePendingWrite(async () => {
    try {
      await chrome.storage.local.set({ [UNDO_PENDING_KEY]: snapshot });
    } catch {
      // 写不进 pending 不该影响书签操作本身（撤销点仍会在轮次结束时尝试落盘）
    }
  });
}

/**
 * 当前正在执行工具、有权往事务里记账的轮次。
 *
 * 为什么需要它：两个窗口可能**同时**跑 Agent（各一条 Port，各自 begin）。
 * `beginUndoTransaction` 遇到已有 active 会先把它收尾，于是**被抢占那一轮的后续操作
 * 会落进新轮次的事务**——在 B 窗口点撤销，会把 A 窗口的删除也一起还原（撤错对象）。
 * 实测：A 删 a1 → B begin → A 删 a2 → B 的撤销点里出现了 `delete:a2`。
 *
 * `endUndoTransaction(expectedRunId)` 早就有防抢占守卫（迟到的收尾不动别人的事务），
 * 但记账这一侧没有对称的保护，所以在这里补。
 */
let recordingOwner: string | null = null;

/** 由 agent 在每个工具执行前设置、执行后清除 */
export function setRecordingOwner(runId: string | null): void {
  recordingOwner = runId;
}

/** 被抢占后丢弃的操作条数（供调用方如实告知用户） */
let droppedBecauseSuperseded = 0;
export function takeDroppedOpCount(): number {
  const n = droppedBecauseSuperseded;
  droppedBecauseSuperseded = 0;
  return n;
}

/** 记录一条可逆操作。没有活动事务时静默忽略（例如测试或非 Agent 触发的写入）。 */
export function recordOp(op: UndoOp): void {
  if (!active) return;
  /*
   * 归属不符 → 丢弃，**不写进别人的事务**。
   * 丢掉这条撤销记录比"撤错对象"好：前者少一条可撤销，后者会让用户在 B 窗口
   * 点一下撤销，把 A 窗口刚做的删除也一起还原。
   */
  if (recordingOwner !== null && active.runId !== recordingOwner) {
    droppedBecauseSuperseded++;
    return;
  }
  active.ops.push(op);
  void persistPending();
}

/** 标记本轮包含删除（删除没有快照，撤销时必须拒绝而不是假装成功） */
export function markDelete(): void {
  if (active) {
    active.containsDelete = true;
    void persistPending(true);
  }
}

/** 当前事务里已记录的操作数（测试与诊断用） */
export function activeOpCount(): number {
  return active?.ops.length ?? 0;
}

/**
 * 结束当前事务并落盘。
 * 没有任何写操作的轮次不会产生撤销点（避免出现「撤销 0 项」的空按钮）。
 */
export async function endUndoTransaction(
  expectedRunId?: string,
  /**
   * 这一轮是否被取消结束。
   *
   * 记下来才能在撤销历史里区分「完整做完的一步」和「取消掉的半步」——
   * 否则两者在用户眼里都是「移动 4 项」，取消后再看历史无从确认该撤销哪一条。
   */
  opts: { interrupted?: boolean } = {},
): Promise<UndoPoint | null> {
  const tx = active;
  // 迟到的收尾不得关闭**别的轮次**的事务：不匹配就不动它。
  // （没有这条时，被抢占后迟到苏醒的旧轮次会把新轮次的事务提前收尾，
  //   新轮次之后的写操作因 active===null 静默丢失撤销记录。）
  if (expectedRunId !== undefined && tx && tx.runId !== expectedRunId) return null;
  active = null;
  cancelTrailingFlush();
  if (!tx || tx.ops.length === 0) return null;
  const point: UndoPoint = {
    id: uid(),
    runId: tx.runId,
    createdAt: Date.now(),
    ops: tx.ops,
    ...(opts.interrupted ? { interrupted: true } : {}),
    ...(tx.orderCheckpoints.size > 0
      ? {
          orderCheckpoints: [...tx.orderCheckpoints.entries()].map(([parentId, order]) => ({
            parentId,
            order,
          })),
        }
      : {}),
    containsDelete: tx.containsDelete,
  };
  let state = await readUndoState();
  /*
   * 读不到就**不能写**。
   *
   * `readUndoState` 读失败时返回 `points: []`，而这只是"我不知道"，不是"没有"。
   * 直接拿它当基线写回，会把用户已有的撤销点全部冲掉——那之后他就再也退不回
   * 之前任何一次整理（0.2.60 / 0.2.61 修的是同一类盲写）。
   *
   * 处理：先原样重试一次（读失败通常是瞬时的）；仍失败就放弃本次写入，
   *         宁可少这一步撤销，也不能抹掉之前所有步骤。
   */
  if (state.readError) {
    state = await readUndoState();
    if (state.readError) {
      /*
       * 用现成的失败上报通道（lastWriteError → 下一次 readUndoState 会把它带成 notice，
       * 界面据此提示），不新造一套。
       */
      lastWriteError = {
        message: `读取撤销记录失败（${state.readError}），本次改动没有写入撤销历史（避免覆盖已有的撤销点）。`,
        at: Date.now(),
      };
      return null;
    }
  }
  // 先按条数上限收敛，再按字节预算裁剪：超配额时**丢最旧的并如实告知**，
  // 而不是让整块写入失败、把「写不进去」显示成「没有可撤销的操作」。
  /*
   * 条数上限的丢弃必须说出来。
   *
   * `slice(0, MAX_UNDO_POINTS)` 会把最旧的挤掉，而 `trimPointsToBudget` 只描述**字节**预算，
   * 于是超出 10 步之后最早那步是**静默消失**的——用户以为"最近 10 次都能撤"，
   * 实际到第 11 次就悄悄丢了第 1 次，等真要用时才发现。
   * 这和"删除类操作丢了撤销"是同一个性质的问题：不是不报错就算没事。
   */
  const all = [point, ...state.points];
  const candidates = all.slice(0, MAX_UNDO_POINTS);
  const droppedByCount = all.length - candidates.length;
  const trim = trimPointsToBudget(candidates, budgetBytes);
  const trimNotice = describeUndoTrim(trim);
  const countNotice =
    droppedByCount > 0
      ? `撤销记录最多保留 ${MAX_UNDO_POINTS} 步，更早的 ${droppedByCount} 步已被丢弃`
      : undefined;
  const freshNotice = [countNotice, trimNotice].filter(Boolean).join('；');
  /*
   * 只有"这次操作大到根本没留下撤销点"才算警告——那是用户真的失去了回退能力。
   * 超过 10 步后滚掉最旧一步是**正常保留策略**，写进撤销面板即可，
   * 不该每做一步就弹一条红色通知（用户会以为哪里坏了）。
   */
  const kind: UndoNoticeKind = trim.droppedTooLarge.length > 0 ? 'warn' : 'info';

  /*
   * 滚出保留窗口的撤销点要同步告知整理记录。
   *
   * 整理记录保留 200 条，撤销点只留 10 步：超过 10 次自动整理后，
   * 更早的记录就失去了「撤销」能力。健康检查把「记录有 runId、撤销点已不在」
   * 判成待修问题，于是用户每次打开设置页都会看到同一个提示、点同一颗修复按钮——
   * 它每次都能"修好"，但下一批整理之后又会冒出来，看起来像永远治不好的病。
   *
   * 在滚出的这一刻就把这些 runId 标成不可撤销，问题从源头成为**已如实记录的事实**，
   * 而不是反复被当成待办。写失败不阻断主流程：撤销点本身已经按策略滚出了。
   */
  const droppedPoints = [...all.slice(MAX_UNDO_POINTS), ...trim.droppedNoRoom, ...trim.droppedTooLarge];
  const droppedRunIds = droppedPoints.map((p) => p.runId).filter(Boolean);
  if (droppedRunIds.length > 0) {
    void markRunIdsUnreversible(droppedRunIds).catch(() => {});
  }
  /*
   * 旧提示只在"仍然描述现状"时保留。
   *
   * 之前是 `freshNotice || state.notice`：一次写盘失败留下的警告会**永远**挂在面板上，
   * 哪怕后面十几次都写成功了。用户看到的就是「撤销记录有变更」反复出现，
   * 却没有任何一步真的丢——提示在说谎。现在只有滚动策略说明（info）会延续，
   * 故障类警告在下次成功落盘时自动消失。
   */
  const notice = freshNotice || (state.noticeKind === 'info' ? state.notice : undefined);
  const noticeTitle = freshNotice
    ? kind === 'warn'
      ? '这一步没有留下撤销记录'
      : '更早的撤销步骤已滚出保留范围'
    : state.noticeTitle;
  const written = await writeUndoPoints(
    trim.kept,
    notice,
    state.terminalRunIds,
    kind,
    noticeTitle,
  );
  if (!written.ok) {
    // 正式点没落盘：**保留（并补全）pending**，让下次启动仍能把它恢复出来。
    // 返回 null 而不是 point——写不进去就不算"已记录"，不能对调用方谎报成功。
    // 刻意补全快照（此刻在途写入已经等干净，不会与它竞争同一个键）
    await savePendingFrom(tx);
    return null;
  }
  // 已正经收尾：先等在途写入落定，再清快照——避免"清理之后才落地的写入"把它复活
  await drainPendingWrites();
  await clearPending();
  return point;
}

/** 仅测试用：丢弃未落盘的活动事务 */
export function resetUndoTransactionForTest(): void {
  active = null;
}

/** 存储结构（v3 起带 terminalRunIds；更早版本只有 points，读取时兼容） */
interface StoredUndo {
  points?: UndoPoint[];
  /** 上一次落盘时的裁剪/失败说明（给用户看的实话） */
  notice?: string;
  /** 提示标题：说明后果（「这一步无法撤销」），不是「记录有变更」 */
  noticeTitle?: string;
  noticeAt?: number;
  noticeKind?: UndoNoticeKind;
  /**
   * **已终结**的 runId（有界，最近的在前）。
   *
   * 为什么需要：去重如果只扫描当前 points，那么一个点被**消费**或**裁剪**之后，
   * 它的 runId 就从存储里消失了。若此时还残留着同一 runId 的 pending（例如
   * "正式点写成功、pending 清理失败"后进程又被杀），下次启动的恢复流程会把它
   * **重新提升成一个新 id 的可执行点**——删除类逆操作于是可以被重复回放，
   * 造成重复子树。终态列表就是给恢复流程看的"这个 runId 已经结清了"。
   *
   * 只存 runId 字符串（是聊天消息 id，不含任何书签内容），并有条数上界。
   */
  terminalRunIds?: string[];
}

export interface UndoState {
  points: UndoPoint[];
  /** 裁剪或写入异常的人话说明；没有异常时为 undefined */
  notice?: string;
  /** 提示标题：说后果，不说"记录有变更" */
  noticeTitle?: string;
  /** notice 产生的时间（UI 据此只提示一次） */
  noticeAt?: number;
  /** notice 的级别：info 只进面板，warn 才值得主动弹一次 */
  noticeKind?: UndoNoticeKind;
  /** 已终结的 runId（有界）：恢复流程据此拒绝复活 */
  terminalRunIds: string[];
  /**
   * 读取失败的原因。有值就说明 `points` **不是**磁盘上的真实内容（而是空数组），
   * 此时任何"读-改-写"都会把已有的撤销点冲掉——写之前必须检查它。
   */
  readError?: string;
}

/**
 * 旧数据没有 `noticeTitle`：按级别补一个说**后果**的标题。
 *
 * 历史提示要么是「超过 N 步滚掉最旧一步」（info），要么是写盘失败（warn）。
 * 补标题时不要写成「撤销记录有变更」——那是实现细节，用户不知道该不该在意。
 */
function defaultNoticeTitle(kind?: UndoNoticeKind): string {
  return kind === 'warn' ? '这一步无法撤销' : '更早的撤销步骤已滚出保留范围';
}

/** 终态 runId 的条数上界：只留最近这么多条，避免无限增长 */
export const MAX_TERMINAL_RUN_IDS = 50;

/** 把一个 runId 记为终态（最近的在前，超出上界就截断） */
export function rememberTerminalRun(prev: string[] | undefined, runId: string): string[] {
  const kept = (prev ?? []).filter((r) => r !== runId);
  return [runId, ...kept].slice(0, MAX_TERMINAL_RUN_IDS);
}

/** 最近一次**写入失败**（原文 + 发生时间）。SW 内存态：重启即丢（那时也没人会看到旧提示） */
let lastWriteError: { message: string; at: number } | null = null;

/**
 * 撤销点预算。默认取 UNDO_BUDGET_BYTES（依据 chrome.storage.local 的 10 MiB 配额）。
 * 留成可变是为了测试能注入极小预算来验证裁剪逻辑，而不必造出几 MB 的假数据。
 */
let budgetBytes = UNDO_BUDGET_BYTES;
export function setUndoBudgetBytes(bytes: number): void {
  budgetBytes = bytes;
}

export async function readUndoPoints(): Promise<UndoPoint[]> {
  return (await readUndoState()).points;
}

/** 读撤销点 + 如实状态（notice 可能来自历史落盘，也可能来自本次写入失败） */
export async function readUndoState(): Promise<UndoState> {
  let raw: StoredUndo | undefined;
  try {
    const data = await chrome.storage.local.get(UNDO_STORAGE_KEY);
    raw = data[UNDO_STORAGE_KEY] as StoredUndo | undefined;
  } catch (e) {
    // 读不出来：既没有点，也不能假装一切正常。
    // readError 会被写盘路径检查——否则"空 points"会被当成真实基线写回去，冲掉所有撤销点。
    const reason = e instanceof Error ? e.message : String(e);
    const base = lastWriteError
      ? {
          points: [],
          terminalRunIds: [],
          notice: lastWriteError.message,
          noticeTitle: '这一步无法撤销',
          noticeAt: lastWriteError.at,
          noticeKind: 'warn' as const,
        }
      : {
          points: [],
          terminalRunIds: [],
          notice: '读取撤销记录失败',
          noticeTitle: '这一步无法撤销',
          noticeAt: 0,
          noticeKind: 'warn' as const,
        };
    return { ...base, readError: reason };
  }
  const points = Array.isArray(raw?.points) ? raw.points : [];
  const terminalRunIds = Array.isArray(raw?.terminalRunIds) ? raw.terminalRunIds : [];
  if (lastWriteError) {
    // noticeAt 用错误发生的时间（而不是"现在"），否则每次刷新都算新提示、反复打扰
    return {
      points,
      terminalRunIds,
      notice: lastWriteError.message,
      noticeTitle: '这一步无法撤销',
      noticeAt: lastWriteError.at,
      noticeKind: 'warn',
    };
  }
  return {
    points,
    terminalRunIds,
    ...(raw?.notice ? { notice: raw.notice } : {}),
    ...(raw?.notice ? { noticeTitle: raw.noticeTitle ?? defaultNoticeTitle(raw.noticeKind) } : {}),
    ...(raw?.noticeAt ? { noticeAt: raw.noticeAt } : {}),
    // 旧数据没有这个字段：历史上存下来的 notice 全是「超过 10 步」这类滚动说明，
    // 按 info 处理，别让升级后的第一次打开又弹一遍。
    ...(raw?.notice ? { noticeKind: raw?.noticeKind ?? 'info' } : {}),
  };
}

/**
 * 落盘。**不再吞掉错误**：写失败必须能被上层看见（否则超配额时表现为
 * 「没有可撤销的操作」，把失败说成了「本来就没有」）。
 * 仍然不向调用方抛错——写不进存储不该让书签操作本身失败。
 */
export async function writeUndoPoints(
  points: UndoPoint[],
  notice?: string,
  terminalRunIds: string[] = [],
  noticeKind: UndoNoticeKind = 'info',
  noticeTitle?: string,
): Promise<{ ok: boolean; error?: string }> {
  const payload: StoredUndo = {
    points,
    ...(terminalRunIds.length > 0 ? { terminalRunIds } : {}),
    ...(notice
      ? { notice, noticeAt: Date.now(), noticeKind, ...(noticeTitle ? { noticeTitle } : {}) }
      : {}),
  };
  try {
    await chrome.storage.local.set({ [UNDO_STORAGE_KEY]: payload });
    lastWriteError = null;
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    lastWriteError = { message: `撤销记录写入失败（${msg}），本次操作将无法撤销`, at: Date.now() };
    return { ok: false, error: msg };
  }
}

/**
 * 清空全部撤销记录（设置页「清空本地数据」用）。
 *
 * 撤销记录里存着**被删书签的子树快照**，属于书签数据的一部分——用户必须有一个入口能删掉它，
 * 否则 docs/privacy.md 里"如何清除"就只能写"清不掉"。**不吞错**：清不掉要让调用方的
 * try/catch 如实提示，而不是显示"已清空"。
 */
export async function clearUndoPoints(): Promise<void> {
  lastWriteError = null;
  // 先等在途写入落定再删：否则一条在路上的 pending 写入会在清空之后把它复活
  await drainPendingWrites();
  await chrome.storage.local.remove(UNDO_STORAGE_KEY);
  // 进行中的快照也要清：否则下次启动会把它恢复成一个"用户以为已经清掉"的撤销点。
  // 如实说明边界：这里**不能**取消正在运行中的轮次——那一轮结束时仍会写下新的撤销点，
  // 这是刻意的语义（用户清的是"已有记录"，不是"正在进行的操作"）。
  await clearPending();
}

/** 取出并移除一个撤销点（不指定 id 时取最新的） */
export async function takeUndoPoint(id?: string): Promise<{ point: UndoPoint | null; removed: boolean }> {
  const state = await readUndoState();
  const points = state.points;
  const idx = id ? points.findIndex((p) => p.id === id) : 0;
  if (idx < 0 || idx >= points.length) return { point: null, removed: false };
  const point = points[idx] ?? null;
  // 不原地改读取到的数组：真实 storage 给的是副本，但"读到的值就地改"本身就是坏习惯
  const remaining = points.filter((_, i) => i !== idx);
  // 移除与"记账"必须落在**同一次写入**里：分两次写会出现"点没了但没记终态"的窗口，
  // 若此时残留 pending 恰好在下次启动被恢复，就又造出一个可重复回放的点。
  // 保留原有 notice：消费一个点不该抹掉"曾丢弃过更早点"的记录。
  const terminal = point ? rememberTerminalRun(state.terminalRunIds, point.runId) : state.terminalRunIds;
  const written = await writeUndoPoints(
    remaining,
    state.notice,
    terminal,
    state.noticeKind ?? 'info',
    state.noticeTitle,
  );
  if (written.ok && point) {
    /*
     * 消费成功就地把 pending 槽改成墓碑。
     *
     * `terminalRunIds` 只有 50 条上界，会被后续轮次挤掉；正式点也会掉出 10 步保留窗口。
     * 两道守卫同时失效时，残留的 pending 会被提升成一个新的可回放撤销点——
     * 用户能对一个已经发生且已经撤销过的操作再撤一次（删除类重复重建子树）。
     */
    await tombstonePending(point.runId);
  }
  // 如实回报是否真的移除：消费失败时点仍在存储里，调用方据此阻止重复回放
  return { point, removed: written.ok };
}

/** 清除进行中事务的快照 */
async function clearPending(): Promise<void> {
  try {
    await chrome.storage.local.remove(UNDO_PENDING_KEY);
  } catch {
    // 清不掉不是无害的：残留的 pending 可能被提升成新的可回放撤销点（见 tombstonePending）
  }
}

/**
 * 把 pending 槽改成"这个 runId 已终结"的墓碑。
 *
 * 撤销点被消费时调用。用**写墓碑**代替 `clearPending()` 的删除：
 * 删除可能失败，而失败之后就没有任何按 runId 的痕迹了（terminalRunIds 有 50 条上界，
 * 会被后续轮次挤掉）。墓碑只占一个 key、不随轮次增长，没有上界问题。
 *
 * 墓碑是惰性的：`ops` 为空，任何读取路径都不会把它当成在途事务；
 * 下一轮 `savePendingFrom` 会用新事务覆盖它。
 */
async function tombstonePending(runId: string): Promise<void> {
  try {
    const snap: PendingTransaction = {
      runId,
      ops: [],
      containsDelete: false,
      orderCheckpoints: [],
      updatedAt: Date.now(),
      terminal: true,
    };
    await chrome.storage.local.set({ [UNDO_PENDING_KEY]: snap });
  } catch {
    // 写不进去就退回 terminalRunIds 那道守卫（它有 50 条上界，但总比没有好）
  }
}

/** 仅测试用：丢弃内存中的活动事务（保留 pending 快照，用于模拟"进程被杀"） */
export function dropActiveForTest(): void {
  active = null;
}

/**
 * 把"被中断的轮次"提升为一个正常的撤销点（Service Worker 启动时调用）。
 *
 * 为什么放在启动时机：启动时能看到的 pending 必然来自**已经死掉的进程**——
 * 当前进程还没有开始任何轮次，因此不会误提升正在进行中的事务。这是这个方案
 * 不需要额外"心跳/存活标记"的原因。
 *
 * 没有 pending（或 pending 里没有任何写操作）时是空操作。
 */
export async function recoverInterruptedTransaction(): Promise<UndoPoint | null> {
  let pending: PendingTransaction | undefined;
  try {
    const data = await chrome.storage.local.get(UNDO_PENDING_KEY);
    pending = data[UNDO_PENDING_KEY] as PendingTransaction | undefined;
  } catch {
    return null;
  }
  if (!pending || !Array.isArray(pending.ops) || pending.ops.length === 0) {
    await clearPending();
    return null;
  }

  // 恢复前先等在途写入落定：否则清理之后可能又来一条旧写入
  await drainPendingWrites();
  const state = await readUndoState();
  /*
   * 读不到就不能提升这条 pending：下面的写盘会以 `state.points` 为基线，
   * 而读失败时它是空数组——写下去等于把用户已有的撤销点全冲掉。
   * pending 保留在原地，下次启动读取正常时再提升（不会丢这段改动）。
   */
  if (state.readError) return null;

  // **终态优先**：这个 runId 已经被消费过（或已终结），说明它的 pending 是陈旧残留
  // ——只清 pending，绝不生成新点。否则删除类逆操作会被重复回放，造出重复子树。
  // 这一条同时覆盖"点已被消费、pending 清理失败、进程又被杀"的完整序列。
  if (state.terminalRunIds.includes(pending.runId)) {
    await clearPending();
    return null;
  }

  // 幂等：同一个事务（runId）已经提升过就不再造第二个点。
  // 覆盖"正式点写入成功、但 clearPending 失败"的情况——否则下次启动会把同一段改动
  // 再提升一次，出现两个都能被回放的点（删除类逆操作会重复重建子树）。
  const already = state.points.find((p) => p.runId === pending!.runId);
  if (already) {
    await clearPending();
    return null;
  }

  const point: UndoPoint = {
    id: uid(),
    runId: pending.runId,
    createdAt: pending.updatedAt || Date.now(),
    ops: pending.ops,
    ...(pending.orderCheckpoints?.length ? { orderCheckpoints: pending.orderCheckpoints } : {}),
    containsDelete: !!pending.containsDelete,
    /*
     * **这一条就是"被中断"的定义**：pending 只可能来自已经死掉的进程，
     * 所以恢复出来的点必然是被中断的那一轮。
     *
     * 0.2.145 加 `interrupted` 时只接到了 `endUndoTransaction`（正常收尾时看
     * signal.aborted），漏了这条产生路径——于是最彻底的中断（整轮被浏览器回收）
     * 反而在撤销历史里显示成普通的一步，用户分不清它是做完的还是断掉的。
     */
    interrupted: true,
  };
  const allRecovered = [point, ...state.points];
  const cappedRecovered = allRecovered.slice(0, MAX_UNDO_POINTS);
  const droppedRecovered = allRecovered.length - cappedRecovered.length;
  const trim = trimPointsToBudget(cappedRecovered, budgetBytes);
  const recoveredNote =
    droppedRecovered > 0
      ? `；撤销记录最多保留 ${MAX_UNDO_POINTS} 步，更早的 ${droppedRecovered} 步已被丢弃`
      : '';
  /*
   * 必须说明「可能少记了几个操作」。
   *
   * pending 是节流落盘的，进程在节流窗口内被杀时，最多 PENDING_MAX_LAG_OPS 个
   * 已经生效的操作不在快照里。恢复出来的点因此可能少于实际改动，而 `applyUndo`
   * 无从知道少了哪些，仍会报 ok:true —— 用户会以为"全撤回了"。
   * 实测：6 条删除不等窗口就杀，撤销点只记 5 条，撤销后只回来 5/6。
   *
   * 这道残余风险消不掉（要消掉就得每个操作都同步落盘，5000 条的整理会被拖垮），
   * 所以**只能如实说**。
   */
  const lagNote = `；快照是节流落盘的，最后最多 ${PENDING_MAX_LAG_OPS} 个操作可能没有被记录，撤销时可能少还原几条`;
  const written = await writeUndoPoints(
    trim.kept,
    `上一轮被中断，已把当时已完成的改动保留为可撤销记录（${summarizeOps(point.ops)}）${recoveredNote}${lagNote}`,
    state.terminalRunIds,
    'warn',
    '上一轮被中断，撤销可能不完整',
  );
  // 写失败时**保留 pending**，下次启动重试——绝不能在正式点落盘前就把它删掉
  if (!written.ok) return null;
  await clearPending();
  return point;
}
