/** ── Agent 消息模型（UI 与 background 共享） ── */

import type { UndoApplyResult, UndoPoint } from '@/lib/undo/types';
import type { CatalogIssue, ModelCatalog } from '@/lib/models/types';
import type { ChatImage } from './image-input';

/**
 * 用户对「这个模型能不能看图」的声明。
 *
 * `auto` 是默认：先问模型目录的 `attachment`，目录也说不知道就**带图去试**，
 * 被 400 拒了再降级。不默认 `unsupported` 的理由：目录对自定义网关 / 本地模型
 * 几乎总是查不到，默认"不能看图"会让这些用户永远发不出图——
 * 猜错的方向必须是"多试一次"，不是"少给能力"。
 */
export type VisionSupport = 'auto' | 'supported' | 'unsupported';

/**
 * 自动整理的目标范围。
 * - `same-root`：只在该书签所属根目录下找分类（历史行为）
 * - `bookmarks-bar`：一律归到「书签栏」下，跨根时先把书签移进书签栏
 */
export type OrganizeTargetScope = 'same-root' | 'bookmarks-bar';

export const VISION_SUPPORT_VALUES: readonly VisionSupport[] = ['auto', 'supported', 'unsupported'];

/** 把任意存下来的值收窄成合法三态；非法值回落 auto */
export function normalizeVisionSupport(raw: unknown): VisionSupport {
  return raw === 'supported' || raw === 'unsupported' ? raw : 'auto';
}

/** 工具执行状态 */
/**
 * running/done/error/canceled。
 *
 * 取消要单列出来：
 *  - user 主动停止 → canceled（已完成的工作量可撤销）
 *  - 工具内部抛错 → error（不可用，因为不知道完成了多少）
 * 这样用户才能判断该不该撤销、撤销的是哪一步。
 */
export type ToolStatus = 'running' | 'done' | 'error' | 'canceled';

/** 待删除提议状态 */
export type DeletionStatus = 'pending' | 'confirmed' | 'declined' | 'executed';

/** 待删除提议（安全机制：默认必须用户确认后才执行；"无需确认"模式下自动执行） */
export interface DeletionProposal {
  id: string;
  bookmarkId: string;
  title: string;
  url?: string;
  reason: string;
  status: DeletionStatus;
  createdAt: number;
  /** 删除全部书签的提议（bookmarkId 为特殊标记，执行时清空所有根的子项） */
  all?: boolean;
}

/** 单次工具调用记录（渲染为聊天中的状态 chip / 删除卡片） */
export interface ToolCallRecord {
  id: string; // 工具调用 id（来自 AI 或本地生成）
  name: string; // 工具名
  args: string; // 参数 JSON 字符串
  status: ToolStatus;
  result?: string; // 执行结果（JSON 文本）
  error?: string;
  deletions?: DeletionProposal[]; // propose_deletions 的提议载荷
  /** 开始执行的时间（UI 用它显示"已经跑了多久"，不用自己猜） */
  startedAt?: number;
  /** 执行耗时（结束时由 agent 填） */
  durationMs?: number;
}

/** 聊天块：文本或工具调用（按到达顺序排列，保证时序正确） */
export type ChatBlock =
  | { kind: 'text'; text: string }
  /**
   * 思考内容（模型的 reasoning）。
   *
   * 为什么单列一种块而不是拼进 text：
   *  - 思考不是回复，混进气泡会让用户以为模型"说了这些"；
   *  - 复制整条回复时必须能跳过它（用户要的是答案，不是思考草稿）；
   *  - 折叠/展开是独立交互，与正文的流式光标互不干扰。
   */
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; record: ToolCallRecord };

/** 一条聊天消息 */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  blocks: ChatBlock[];
  createdAt: number;
  /**
   * 这条用户消息附带的图片（已压缩的 data URL）。
   *
   * 单独存字段而不是塞进 `blocks`：图片不是"一段文字"，渲染、复制、
   * 历史转写、重试都要按不同规则处理；混进文本块会让每一处都得再判断一次。
   */
  images?: ChatImage[];
  /**
   * 这条回复还在生成中。
   *
   * 落盘时也带着它——于是"页面被关掉/进程被杀"留下的半截消息可以被识别出来：
   * 重新打开时凡是还挂着 streaming 的，都是**被打断**，而不是"模型什么都没返回"。
   * 这两种情况对用户的含义完全不同：前者该保留已生成的部分，后者才该重试。
   */
  streaming?: boolean;
  /** 被打断过（重新打开时由残留的 streaming 推断出来） */
  interrupted?: boolean;
  /**
   * 这一轮**请求失败**了（网络 / 401 / 5xx / 超时）。
   *
   * 以前失败只是在 blocks 里追加一个 `⚠ …` 文本块——于是它和普通回复**无法区分**：
   * `hasText` 为真、`retrySafety` 照常放过、底部的「重新生成」也仍按普通消息对待
   * （只在 hover 时出现，键盘与触屏用户根本看不到）。
   * 失败时重试是用户唯一能做的事，所以这个状态必须显式记录下来。
   */
  failed?: string;
  /** 用户消息发送时附带的上下文文件夹（消息内展示 Agent 视野） */
  contextFolderId?: string;
}

/**
 * 思考强度。`'auto'` 表示「不指定，按模型默认」。
 *
 * 标准档位在这里列出来，只为类型提示与文档；**运行时接受任何合法 token**
 * （`ultra`、`3`、厂商新档位都可能被你的端点认识）。净化规则见
 * `lib/models/effort.ts`：去空白、转小写、长度 ≤ 24、只允许字母数字与 `- _ . :`。
 *
 * 为什么不用枚举把值域钉死：目录（models.dev）只是"上游声称支持什么"的快照，
 * 网关/中转/自建服务的能力经常超出这张表；把用户的选择限制在快照里，
 * 就会变成"设置页能点、端点却不认"或"端点认、设置页却不让选"。
 */
export type ReasoningEffort =
  | 'auto'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  // 任意合法自定义档位（保留字面量提示，同时允许自定义字符串）
  | (string & {});

/** AI 连接配置（options 页配置，chrome.storage.local 明文存储） */
export interface AIConfig {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 删除执行模式：confirm = 始终需用户确认；auto = AI 删除提议自动执行（默认需确认更安全） */
  deleteMode?: 'confirm' | 'auto';
  /**
   * 轮次级计划模式：开启后，每个工具回次里的**写操作**先收成计划、等用户确认再执行。
   * 默认关闭（保持既有行为）——默认开启会改变所有现有用户的操作节奏，属产品决策。
   */
  planMode?: boolean;
  /**
   * 模型上下文长度（token）。
   * **不填 = 跟随所选模型的已知窗口**（见 `getModelContextWindow`）；手动填写则以其为准。
   * 历史上这里恒为 1M、与模型无关，导致 128K 的模型拿到 8 倍于真实窗口的预算——
   * 那次事故之后改为"跟随模型"，并靠 `configVersion` 把旧配置里的 1M 迁移掉。
   */
  contextWindow?: number;
  /** 配置结构版本：缺省视为 v0（0.2.26 及更早），其 contextWindow 不再作为显式值 */
  configVersion?: number;
  /** 自动压缩阈值（0.5~0.95）：历史用量达到 窗口×阈值 时触发压缩，默认 0.8 */
  compressThreshold?: number;
  /** 上下文自动压缩：达到阈值时压缩早期消息再继续 */
  autoCompress?: boolean;
  /**
   * 新书签自动整理：新建书签后自动分类归位（默认开启）。
   * 关闭后只保留手动整理入口，不产生任何后台移动。
   */
  autoOrganizeNew?: boolean;
  /**
   * 自动整理是否允许调用 AI（默认 true）。
   * 关掉后仍会走本地规则与域名兜底——功能不消失，只是「收藏一个书签」不再产生一次 API 调用。
   * 面向两类用户：在意 token 成本的，以及不想让收藏动作把网址发给服务商的。
   */
  autoOrganizeAi?: boolean;
  /**
   * 自动整理的目标范围。
   *
   * `same-root`（默认，历史行为）：只在该书签所属的根目录下找分类。
   * Chrome 常把新收藏丢进「其他书签」「移动设备书签」，而这些根下通常没有分类，
   * 于是书签会永远留在那个游离根里，看起来像"根本没整理"。
   *
   * `bookmarks-bar`：先在「书签栏」下找分类；书签原本在别的根时，先把它移进书签栏。
   * 这样"新收藏一律归到书签栏"这件事才真正成立。
   */
  organizeTargetScope?: OrganizeTargetScope;
  /**
   * 整理先落暂存区（默认开启，见 `lib/ai/organize-staging.ts`）。
   *
   * 开着时，Agent 的新分类先建在书签栏下的「自动整理」里，用户在「整理记录」里
   * 点「应用」才搬进目标文件夹（也可以直接放到书签栏，或者放弃让书签回原位）。
   * 关掉则恢复"直接写进用户文件夹"的老行为——适合已经认可它分类习惯的人。
   */
  organizeStaging?: boolean;
  /**
   * 自定义请求头（多行 `Name: Value`）。
   *
   * 有些 OpenAI 兼容网关在标准协议之外要求额外请求头，缺了直接 400——
   * 最典型的是 OpenCode Go 的 `x-opencode-session`（2026-09-06 起强制）。
   * 解析与安全约束见 `lib/ai/request-headers.ts`（禁止覆盖 Authorization、拒绝 CRLF 注入）。
   */
  customHeaders?: string;
  /**
   * 预设要求的**会话头名**（如 `x-opencode-session`）。由 Provider 预设带入，用户不必手填。
   * 值为稳定会话 ID，见 `getStableSessionId()`：必须稳定，否则服务端路由被打散、缓存全失效。
   */
  sessionHeader?: string;
  /** 对用户的称呼（空 = 不提；不要编一个"主人"出来） */
  addressName?: string;
  /** 回答详略：concise = 先给结论；detailed = 展开解释 */
  verbosity?: 'concise' | 'normal' | 'detailed';
  /** 主动程度：quiet = 只在被问时说；active = 主动提具体建议 */
  proactivity?: 'quiet' | 'normal' | 'active';
  /**
   * 思考强度（reasoning effort）。`'auto'` = 跟随模型（由 models.dev 目录给出该模型的可用档位）。
   *
   * 值域故意做成字符串而不是枚举数字：各家档位名不统一（OpenAI 有 none/xhigh/max，
   * DeepSeek 只有 low/high/max），归一化在 `lib/models/catalog.ts` 的 pickEffort 里做，
   * 这里只存「用户想要的那一档」，具体发什么由模型能力决定。
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * 这个模型能不能看图。`auto` = 先看模型目录的 `attachment`，查不到就带图去试。
   *
   * 为什么要给用户手动开关：目录对自定义网关 / 中转 / 本地模型基本查不到，
   * 而这些恰恰是最容易"明明支持多模态、却被当成不支持"的场景。反过来，
   * 已知端点不认图时提前声明，可以省掉每次发图都先吃一个 400 的往返。
   */
  visionSupport?: VisionSupport;
}

/** ── UI ↔ background 长连接 Port 协议（聊天流式代理） ── */

/** UI → background */
export type ChatInbound =
  | {
      type: 'chat:send';
      messageId: string; // UI 生成的 assistant 消息 id，用于回传事件
      text: string;
      history: ChatMessage[]; // 历史消息快照（不含本次）
      contextFolderId?: string; // 用户当前查看的文件夹
      /** 本次随消息发送的图片（data URL，已压缩） */
      images?: ChatImage[];
    }
  | { type: 'chat:cancel' }
  /** 计划模式：用户对 chat:plan 的决定（必须带 messageId，只结算对应轮次） */
  | { type: 'chat:plan_decision'; messageId: string; approved: boolean }
  // 保活心跳：MV3 下 SW 约 30s 无事件即被回收，长任务（大库检测/分类）期间
  // LLM 往返可能超过该窗口；UI 每 20s 发一次 ping，消息到达即重置空闲计时器
  | { type: 'chat:ping' };

/** background → UI */
export type ChatOutbound =
  | { type: 'chat:start'; messageId: string }
  | { type: 'chat:delta'; messageId: string; text: string }
  /**
   * 思考增量（与正文分开投递）。
   *
   * 单独一种事件的理由：UI 要把它渲染到另一个容器里（可折叠的思考区），
   * 如果复用 chat:delta，前端只能靠字符串特征猜——那种猜法迟早会把正文误判成思考。
   */
  | { type: 'chat:reasoning'; messageId: string; text: string }
  /**
   * 本轮重发：上一次尝试已吐出的内容作废（UI 清空该消息后再接收新回复）。
   * 没有它，"回复中途断流 → 自动重试"就会把两段文本首尾相接，用户看到重复拼接的怪回复。
   */
  | { type: 'chat:restart'; messageId: string }
  /**
   * 模型不支持图片：这一轮已去掉图片、只保留文字重发。
   *
   * 单独一条事件而不是拼进正文：它不是模型说的话，不该进气泡、不该被复制；
   * 但用户必须知道图没送出去，否则会以为模型"看过了却答错"。
   */
  | { type: 'chat:vision_unsupported'; messageId: string }
  /**
   * 阶段状态：连接模型 / 等待首字节 / 正在出字 / 正在跑工具 / 重试等待。
   * 没有它的时候，长时间无增量只能靠一个转圈图标，用户不知道是在思考还是卡死。
   */
  | {
      type: 'chat:status';
      messageId: string;
      phase: 'connecting' | 'thinking' | 'streaming' | 'tool' | 'retrying';
      detail?: string;
      attempt?: number;
      startedAt?: number;
    }
  | { type: 'chat:tool_start'; messageId: string; record: ToolCallRecord }
  /** 计划模式：本回次待执行的写操作清单，等 UI 确认后才会执行 */
  | { type: 'chat:plan'; messageId: string; steps: { name: string; label: string; count: number; countDeclared: boolean; summary: string; preview: boolean }[] }
  | { type: 'chat:tool_progress'; messageId: string; recordId: string; text: string }
  | { type: 'chat:tool_done'; messageId: string; record: ToolCallRecord }
  | { type: 'chat:tool_error'; messageId: string; record: ToolCallRecord }
  | { type: 'chat:done'; messageId: string }
  | { type: 'chat:cancelled'; messageId: string }
  | { type: 'chat:error'; messageId: string; message: string };

/** ── 一次性消息协议（runtime.sendMessage，用于非流式请求） ── */

/** UI → background */
import type { OrganizeLogEntry, OrganizeStats } from '@/lib/ai/organize-log';
import type { OptOutEntry } from '@/lib/ai/organize-optout';

export type OneShotInbound =
  | { type: 'ai:test'; config: AIConfig }
  | { type: 'ai:models'; config: AIConfig }
  /**
   * 模型目录（models.dev）。force = 用户点「刷新」，忽略 24h 缓存。
   *
   * 走 background 代理的原因：上游 api.json 有 5.7 MB，
   * 侧边栏/设置页各自拉一遍既浪费流量，也会让 MV3 的每个页面各存一份缓存。
   */
  | { type: 'ai:catalog'; force?: boolean }
  | { type: 'deletions:execute'; items: { proposalId: string; bookmarkId: string }[] }
  | { type: 'sidepanel:open'; windowId: number }
  | { type: 'seed:consume' }
  // 操作日志：列出 / 撤销最近的写操作（一个 Agent 轮次 = 一个撤销点）
  | { type: 'undo:list' }
  | { type: 'undo:apply'; id?: string }
  // 查询当前是否有 Agent 任务在跑（SW 活着才有准确状态；SW 已回收 = 任务已中断）
  | { type: 'task:status' }
  // 自动整理记录：回看 / 清空 / 重试失败的 / 补整理散落书签
  | { type: 'organize:list' }
  | { type: 'organize:clear' }
  | { type: 'organize:retry'; id: string }
  // 一次性重试所有「可重试」的失败记录（网络抖动后常有十几条）
  | { type: 'organize:retry:all' }
  // 撤销某次自动整理（按日志条目的 runId 找对应撤销点）
  | { type: 'organize:undo'; id: string }
  // 自动整理的「站点免打扰」名单：查看 / 清空
  | { type: 'organize:optout:list' }
  | { type: 'organize:optout:clear' }
  // 只恢复某一个站点（比「全部恢复」细一档）
  | { type: 'organize:optout:remove'; domain: string };

/** background → UI（sendResponse 载荷） */
export type OneShotOutbound =
  | { type: 'ai:test:result'; ok: boolean; message: string; model?: string }
  | { type: 'ai:models:result'; ok: boolean; models: string[]; message: string; contextWindow?: number }
  | {
      type: 'ai:catalog:result';
      ok: boolean;
      catalog: ModelCatalog;
      /**
       * 本次是否真的走了网络。false 且 error 非空 = 这份目录来自缓存或内置快照，
       * UI 必须如实标注（"离线快照，可能过期"），不能当作最新数据。
       */
      refreshed: boolean;
      /** null = 正常；非空 = 这次没拉到（文案里已说明当前数据来源） */
      error: string | null;
      /** 归一化时被丢掉的坏条目 */
      issues: CatalogIssue[];
    }
  | { type: 'deletions:result'; count: number; failed: { proposalId: string; error: string }[] }
  | { type: 'sidepanel:opened'; ok: boolean }
  | { type: 'seed:value'; text?: string; folderId?: string; notice?: string }
  | {
      type: 'undo:list:result';
      points: UndoPoint[];
      notice?: string;
      /** 提示标题：说后果（「这一步无法撤销」），不是「记录有变更」 */
      noticeTitle?: string;
      noticeAt?: number;
      /** info 只进面板，warn 才值得弹一次通知 */
      noticeKind?: 'info' | 'warn';
    }
  | { type: 'undo:apply:result'; result: UndoApplyResult }
  | { type: 'task:status:result'; running: boolean }
  | {
      type: 'organize:list:result';
      entries: OrganizeLogEntry[];
      stats: OrganizeStats;
      /** 读取失败时的原因：有它就表示 entries 不可信（不是"没有记录"） */
      error?: string;
    }
  | { type: 'organize:clear:result'; ok: boolean }
  | { type: 'organize:retry:result'; ok: boolean; detail: string }
  | { type: 'organize:retry:all:result'; attempted: number; succeeded: number; failed: number; detail: string }
  | { type: 'organize:undo:result'; ok: boolean; detail: string }
  | { type: 'organize:optout:list:result'; domains: OptOutEntry[] }
  | { type: 'organize:optout:clear:result'; ok: boolean }
  | { type: 'organize:optout:remove:result'; ok: boolean };

/** contextMenus 种子指令（存储中转，侧边栏挂载时消费） */
export interface SeedPayload {
  text: string;
  folderId?: string;
  /** 非指令类提示（如右键的书签已不存在）：消费方 toast 展示，不发给 Agent */
  notice?: string;
  createdAt: number;
}
