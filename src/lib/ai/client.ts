/** ── OpenAI 兼容 Chat Completions 客户端（流式 + 工具调用） ── */

import { normalizeBaseUrl } from '../providers';
import { createSseAccumulator, finalizeToolCalls, type StreamToolCall } from './stream';
import { lookupActiveModel } from '@/lib/models/runtime';
import { buildRequestHeaders, getStableSessionId } from './request-headers';
import type { AIConfig } from './types';
import { reasoningPayload } from '@/lib/models/request';
import {
  degradeImagesForRetry,
  isImageOnlyContent,
  isVisionUnsupportedError,
  type ContentPart,
} from './image-input';

/** AI 请求错误（携带用户可读的中文信息） */
export class ChatError extends Error {
  status?: number;
  /** 显式不可重试：例如推理模型正在思考、只是还没吐字，重发只会把思考从头再来一遍 */
  retriable?: boolean;

  constructor(message: string, status?: number, opts?: { retriable?: boolean }) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
    this.retriable = opts?.retriable;
  }
}

/** 发送给 API 的消息（OpenAI 协议） */
export interface ApiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /**
   * 纯文本消息用字符串；带图片的 user 消息用多模态片段数组。
   *
   * 数组只在 `image-input.ts` 里拼装，且**只在 user 消息上出现**——
   * assistant/tool 消息发数组会被 OpenAI 兼容网关直接 400。
   */
  content: string | null | ContentPart[];
  tool_calls?: ApiToolCall[];
  tool_call_id?: string;
}

/** API 工具调用对象 */
export interface ApiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 单轮完成的 assistant 结果 */
export interface AssistantTurn {
  content: string;
  toolCalls: ApiToolCall[];
  /** 本轮思考内容（没有思考的模型为 undefined） */
  reasoning?: string;
}

/** 流式回调（由 Agent 循环转发给 UI） */
export type StreamPhase = 'connecting' | 'thinking' | 'streaming' | 'retrying';

export interface StreamStatus {
  phase: StreamPhase;
  /** 第几次尝试（从 1 开始） */
  attempt?: number;
  /** 给用户看的一句话（工具名、错误摘要） */
  detail?: string;
  /** 重试前的等待时间 */
  waitMs?: number;
  /** 这个阶段开始的时间（工具心跳沿用第一次的开始时间） */
  startedAt?: number;
}

export interface StreamHandlers {
  onText: (text: string) => void;
  /**
   * 思考增量（与正文本分开）。没有它，「显示思考内容」就无从下手——
   * 旧代码把思考当正文的兄弟一起丢掉了。
   */
  onReasoning?: (text: string) => void;
  onToolCall: (toolCall: ApiToolCall) => void;
  /** 请求失败自动重试提示（attempt 从 1 开始） */
  onRetry?: (attempt: number) => void;
  /** 模型不支持图片、已去掉图片保留文字重发（UI 据此提示「当前模型不支持图片」） */
  onVisionUnsupported?: () => void;
  /** 阶段变化：连接 / 等待首字节 / 开始出字 / 重试中。UI 用它显示"到底在干什么" */
  onStatus?: (status: StreamStatus) => void;
  /**
   * 重试会重发整轮、且上一轮已经吐出过内容时调用：
   * UI 必须把那段半截文本作废，否则两段回复会首尾相接（重复/看不懂的拼接）。
   */
  onRestart?: () => void;
}

/** 首字节超时：从发出请求到收到**第一个字节**（含推理模型的长思考） */
const FIRST_CHUNK_TIMEOUT = 120_000;
/**
 * 推理模型的首字节窗口：思考本身也是工作，不能因为"没吐字"就 2 分钟掐掉重来。
 * 普通模型 120s 没响应大概率是网关挂了；推理模型可能真的在想 5 分钟。
 */
const REASONING_FIRST_TIMEOUT = 480_000;
/** 空闲超时：两次数据之间的最大间隔（网关挂起、连接被掐断都落在这里） */
const IDLE_TIMEOUT = 60_000;

/**
 * 这个请求是不是推理模型。
 * 目录可用时以能力为准；目录没预热时用显式档位 / 常见模型名兜底。
 */
export function isReasoningRequest(config: AIConfig): boolean {
  const model = lookupActiveModel(config.model);
  if (model) return model.reasoning.supported;
  if (config.reasoningEffort && config.reasoningEffort !== 'auto') return true;
  return /(?:^|[-_/])(o1|o3|o4|r1|reasoner|thinking|qwq|k2)(?:$|[-_/])/i.test(config.model);
}
/** 失败自动重试次数（不含首次请求） */
const MAX_RETRIES = 5;
/** 指数退避基数：1s → 2s → 4s → 8s → 16s */
const RETRY_BASE_MS = 1000;

/** 可重试的错误：网络层（无 status）、限流 429、服务端 5xx。认证/参数/取消类不重试 */
export function isRetriableError(e: unknown): boolean {
  if (!(e instanceof ChatError)) return false;
  if (e.retriable === false) return false;
  const status = e.status;
  if (status === undefined) return true; // 网络层错误 / 超时 / 传输中断
  if (status === 429) return true; // 限流：退避后重试
  return status >= 500;
}

/** 可中止的等待（用户取消时立即中断退避；signal 已中止则直接拒绝） */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ChatError('请求已取消', 499));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new ChatError('请求已取消', 499));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 超时提示文案（纯函数，可单测）：区分"一直没响应（含推理长思考）"与"回复中途断了" */
export function formatTimeoutMessage(received: boolean, firstMs: number, idleMs: number): string {
  if (received) {
    return `AI 回复在传输过程中中断（超过 ${Math.round(idleMs / 1000)} 秒没有新数据）。`;
  }
  if (firstMs >= 240_000) {
    // firstMs 单位是毫秒；旧实现误除以 60，把 8 分钟（480_000ms）报成了「8000 分钟」
    return `模型已经思考了 ${Math.round(firstMs / 60_000)} 分钟，仍然没有输出。可以继续等待，或停止后重试。`;
  }
  return `AI 服务在 ${Math.round(firstMs / 1000)} 秒内没有任何响应。可能是模型仍在思考，也可能是连接挂了；请手动重试。`;
}

/**
 * 活动式看门狗。
 *
 * 为什么不用「一个总超时盖全程」：那会把"生成得慢但一直在出字"和"连接已经死了"
 * 当成同一件事——长回复（大库整理、推理模型）会被硬生生掐断，而真正挂死的连接
 * 又要等满总时长才被发现。这里改成按活动计时：收到数据就重置，首字节与后续间隔分开配。
 */
class ActivityWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 是否由本看门狗触发的中断（区别于用户取消） */
  timedOut = false;
  /** 是否已收到过任何数据（用于区分"首字节超时"与"中途空闲超时"） */
  private received = false;

  constructor(
    private readonly ctrl: AbortController,
    private readonly firstMs: number,
    private readonly idleMs: number,
  ) {}

  private reset(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.ctrl.abort();
    }, ms);
  }

  /** 开始计时（首字节窗口） */
  arm(): void {
    this.reset(this.firstMs);
  }

  /** 收到数据：切到空闲窗口重新计时 */
  kick(): void {
    this.received = true;
    this.reset(this.idleMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 这一轮超时是不是「一个字节都没收到」 */
  firstChunkTimeout(): boolean {
    return !this.received;
  }

  /** 超时文案：区分"一直没响应"与"回复中途断了" */
  timeoutMessage(): string {
    return formatTimeoutMessage(this.received, this.firstMs, this.idleMs);
  }
}

/**
 * 装配请求头（三处请求共用：流式 / 非流式降级 / 连接测试）。
 *
 * 为什么必须共用：原先 `chatCompletion` 与 `testConnection` 各写一遍
 * `{ 'Content-Type' } + Authorization`，于是加了自定义请求头之后必然出现
 * 「聊天能通、点测试连接报 400」的错位——两条路径的请求头不是同一个来源。
 * 现在只要改这一处，三条路径一起变。
 *
 * 会话头只在预设确实要求时才去读 storage（`getStableSessionId` 要动 storage，
 * 对 OpenAI/DeepSeek 这类不需要的预设没必要付这个代价）。
 */
async function makeHeaders(config: AIConfig): Promise<Record<string, string>> {
  const sessionId = config.sessionHeader ? await getStableSessionId() : undefined;
  return buildRequestHeaders(config, sessionId);
}

/**
 * 发送一轮 chat completion（优先流式，失败自动降级非流式重试一次；
 * 可恢复错误（网络/5xx/429/超时/传输中断）自动重连最多 MAX_RETRIES 次，指数退避）。
 * 所有网络请求都经由 background Service Worker 发出，无 CORS 限制。
 */
export async function chatCompletion(
  config: AIConfig,
  messages: ApiMessage[],
  tools: unknown[],
  signal: AbortSignal,
  handlers: StreamHandlers,
): Promise<AssistantTurn> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (!baseUrl) throw new ChatError('Base URL 未配置，请先在设置页填写。');
  if (!config.model) throw new ChatError('模型未配置，请先在设置页选择模型。');

  const url = `${baseUrl}/chat/completions`;
  const headers = await makeHeaders(config);

  // 追踪"已投递给 UI 的内容"：重试前必须让 UI 作废它，否则两段回复会拼在一起
  let hasOutput = false;
  const wrappedHandlers: StreamHandlers = {
    onText: (t) => {
      hasOutput = true;
      handlers.onText(t);
    },
    /*
     * 思考增量必须在这里转发。
     *
     * 之前 wrappedHandlers 只包了 onText / onToolCall，requestStream 拿到的
     * handlers.onReasoning 是 undefined —— 模型明明流了 reasoning_content，
     * UI 却一个思考块都收不到。这就是"还是没有展示思考过程"的根因。
     */
    onReasoning: (t) => {
      hasOutput = true;
      handlers.onReasoning?.(t);
    },
    onToolCall: (tc) => {
      hasOutput = true;
      handlers.onToolCall(tc);
    },
  };

  const reasoning = isReasoningRequest(config);
  let retried = 0;
  /*
   * 这一轮实际发送的消息。
   *
   * 模型不支持视觉时要**保留文字重发一次**，但只能在原始消息上做一次：
   * 降级后的请求若再失败（这次是真错误），拿降级版继续重试会把
   * 「图片不支持」这条信息丢掉，用户只看到第二个莫名其妙的错误。
   */
  let attemptMessages = messages;
  let visionDegraded = false;
  for (;;) {
    // 推理模型从请求发出那一刻就在思考，不该先显示「连接模型」让人以为还没开始
    handlers.onStatus?.({
      phase: reasoning ? 'thinking' : 'connecting',
      attempt: retried + 1,
      startedAt: Date.now(),
    });
    try {
      return await requestStream(
        url,
        headers,
        config,
        attemptMessages,
        tools,
        signal,
        wrappedHandlers,
        reasoning ? REASONING_FIRST_TIMEOUT : FIRST_CHUNK_TIMEOUT,
        reasoning,
      );
    } catch (e) {
      // 流式被拒绝（部分代理/旧端点不支持 stream:true）时，仅在尚无任何输出时降级为非流式重试一次；
      // 仅对「端点类」状态码降级（400/404/405），内容性错误（422+）重试只会浪费一次请求
      if (
        !hasOutput &&
        e instanceof ChatError &&
        e.status !== undefined &&
        [400, 404, 405].includes(e.status)
      ) {
        try {
          return await requestNonStream(url, headers, config, attemptMessages, tools, signal, wrappedHandlers);
        } catch (e2) {
          // 降级也失败：继续走外层重试判断
          if (!(e2 instanceof ChatError)) throw e2;
          e = e2;
        }
      }
      /*
       * 模型不支持图片：去掉图片、保留文字重发一次。
       *
       * 顺序很关键——先确认"不是端点不认 stream"，再怀疑多模态。
       * 只在真的带了图片时才做；否则 400 是参数/权限问题，去图重发解决不了任何事。
       */
      if (
        !visionDegraded &&
        !hasOutput &&
        e instanceof ChatError &&
        isVisionUnsupportedError(e.status, e.message)
      ) {
        /*
         * 当前这条用户消息只有图片、没有文字时，去图重发等于发一条空消息。
         * 必须在降级前判断：否则用户只会收到一句莫名其妙的占位文本，
         * 而不是"换一个支持视觉的模型"这个真正可执行的下一步。
         */
        const currentUser = [...attemptMessages].reverse().find((m) => m.role === 'user');
        if (currentUser && isImageOnlyContent(currentUser.content)) {
          throw new ChatError(
            '当前模型不支持图片，而这条消息只有图片、没有文字。请换一个支持视觉的模型，或补充文字后重发。',
            400,
          );
        }
        const degraded = degradeImagesForRetry(attemptMessages);
        if (degraded) {
          visionDegraded = true;
          attemptMessages = degraded;
          handlers.onVisionUnsupported?.();
          continue;
        }
      }
      // 可恢复错误自动重连（用户取消的 499 不在重试范围）
      if (retried >= MAX_RETRIES || !isRetriableError(e)) throw e;
      retried++;
      // 已经吐出过半截内容：先让 UI 作废它，再重发整轮。
      // 不做这件事正是"回复中途断流后既没重试、又留着一段残文"的由来。
      if (hasOutput) {
        handlers.onRestart?.();
        hasOutput = false; // UI 已清空，后续可重新投递
      }
      const waitMs = Math.min(RETRY_BASE_MS * 2 ** (retried - 1), 8_000);
      handlers.onRetry?.(retried);
      handlers.onStatus?.({
        phase: 'retrying',
        attempt: retried + 1,
        detail: e instanceof ChatError ? e.message : String(e),
        waitMs,
        startedAt: Date.now(),
      });
      await sleep(waitMs, signal);
    }
  }
}

/** 流式请求 */
async function requestStream(
  url: string,
  headers: Record<string, string>,
  config: AIConfig,
  messages: ApiMessage[],
  tools: unknown[],
  signal: AbortSignal,
  handlers: StreamHandlers,
  firstMs: number = FIRST_CHUNK_TIMEOUT,
  reasoning = false,
): Promise<AssistantTurn> {
  // 已中止的 signal 不会触发 addEventListener 回调，必须显式检查
  if (signal.aborted) throw new ChatError('请求已取消', 499);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort);
  const watchdog = new ActivityWatchdog(ctrl, firstMs, IDLE_TIMEOUT);
  watchdog.arm();
  /*
   * 推理模型「一直没吐字」不等于挂起：它可能正在思考。
   * 这种情况不能自动重试——重试会让整段思考从头再来，用户看到的是永远等不到结果。
   * 只有真正的中途空闲超时才允许重连。
   */
  const timeoutError = () =>
    new ChatError(watchdog.timeoutMessage(), undefined, {
      retriable: !watchdog.firstChunkTimeout(),
    });

  let accumulator: ReturnType<typeof createSseAccumulator> | null = null;

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages,
          tools,
          stream: true,
          temperature: 0.4,
          // 思考强度：默认 auto 时不加任何字段（请求体保持原样，不把能用的端点打成 400）
          ...(reasoningPayload(config.providerId, config.reasoningEffort) ?? {}),
        }),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (watchdog.timedOut) throw timeoutError();
      throw toNetworkError(e);
    }
    if (watchdog.timedOut) throw timeoutError();
    if (!response.ok) throw await toHttpError(response);
    handlers.onStatus?.({ phase: 'thinking', startedAt: Date.now() });

    const reader = response.body?.getReader();
    if (!reader) throw new ChatError('AI 服务返回了空响应。');

    let announcedStreaming = false;
    const announceStreaming = () => {
      if (announcedStreaming) return;
      announcedStreaming = true;
      handlers.onStatus?.({ phase: 'streaming', startedAt: Date.now() });
    };
    accumulator = createSseAccumulator({
      onText: (t) => {
        announceStreaming();
        handlers.onText(t);
      },
      onReasoning: (t) => {
        announceStreaming();
        handlers.onReasoning?.(t);
      },
    });

    for (;;) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = await reader.read());
      } catch (e) {
        if (watchdog.timedOut) throw timeoutError();
        throw e;
      }
      if (done) break;
      watchdog.kick(); // 收到数据 → 切到空闲窗口重新计时
      if (value) accumulator.push(value);
    }
  } catch (e) {
    if (signal.aborted) throw new ChatError('请求已取消', 499);
    if (e instanceof ChatError) throw e;
    if (watchdog.timedOut) throw timeoutError();
    throw toNetworkError(e);
  } finally {
    watchdog.stop();
    signal.removeEventListener('abort', onAbort);
  }

  const result = accumulator!.end();

  /**
   * 流被中途掐断的判据：**没收到 [DONE]/finish_reason** 且 **工具调用参数是半截 JSON**。
   *
   * 两个条件缺一不可：
   * - 只按"没收到 [DONE]"判——不少兼容端点不发 [DONE] 也不带 finish_reason，会把正常回复误杀；
   * - 只按"参数不是合法 JSON"判——那是模型自己的输出问题，照常交给执行器报错即可，
   *   重试 5 次只会白烧请求。
   * 两者同时成立才是"传输断了"，且此时必须当**失败**处理：半截参数发出去会变成
   * 一个假的"未知工具/执行失败"，用户看到的就是agent莫名报错。
   */
  if (!result.completed && (!result.argsComplete || result.pendingTail)) {
    throw new ChatError('AI 回复在传输中被截断，工具调用参数不完整。');
  }
  // finish_reason=length：输出被 max_tokens 截断。不抛错（内容本身有效），但如实告警，
  // 免得把一段没说完的话当成完整回答。
  if (result.finishReason === 'length') {
    console.warn('[MarkAI] 模型输出被长度限制截断（finish_reason=length），回复可能不完整。');
  }

  const toolCalls = finalizeToolCalls(result.toolCalls as StreamToolCall[]);
  toolCalls.forEach((tc) => handlers.onToolCall(tc));
  return { content: result.content, toolCalls, reasoning: result.reasoning };
}

/** 非流式请求（降级路径） */
async function requestNonStream(
  url: string,
  headers: Record<string, string>,
  config: AIConfig,
  messages: ApiMessage[],
  tools: unknown[],
  signal: AbortSignal,
  handlers: StreamHandlers,
): Promise<AssistantTurn> {
  // 已中止的 signal 不会触发 addEventListener 回调，必须显式检查
  if (signal.aborted) throw new ChatError('请求已取消', 499);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort);
  // 非流式没有"流"可言，一个请求超时足够
  const timeout = setTimeout(() => ctrl.abort(), FIRST_CHUNK_TIMEOUT);

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages,
          tools,
          stream: false,
          temperature: 0.4,
          ...(reasoningPayload(config.providerId, config.reasoningEffort) ?? {}),
        }),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw toNetworkError(e);
    }
    if (!response.ok) throw await toHttpError(response);

    let json: {
      choices?: { message?: { content?: string | null; tool_calls?: ApiToolCall[] } }[];
    };
    try {
      json = (await response.json()) as typeof json;
    } catch {
      throw new ChatError('AI 服务返回了无法解析的响应。');
    }

    const message = json.choices?.[0]?.message;
    if (!message) throw new ChatError('AI 服务返回了空响应。');

    const content = message.content ?? '';
    const toolCalls = (message.tool_calls ?? [])
      .filter((tc) => tc.function?.name)
      .map((tc) => ({ ...tc, function: { ...tc.function, arguments: tc.function.arguments ?? '{}' } }));
    if (content) handlers.onText(content);
    toolCalls.forEach((tc) => handlers.onToolCall(tc));
    return { content, toolCalls };
  } catch (e) {
    if (signal.aborted) throw new ChatError('请求已取消', 499);
    if (e instanceof ChatError) throw e;
    throw toNetworkError(e);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}

/** 连接测试：发送极短请求验证配置（非流式） */
export async function testConnection(config: AIConfig): Promise<{ ok: boolean; message: string; model?: string }> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  if (!baseUrl) return { ok: false, message: '请先填写 Base URL。' };
  if (!config.model) return { ok: false, message: '请先填写模型名称。' };

  const headers = await makeHeaders(config);

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 4,
        stream: false,
      }),
      signal: ctrl.signal,
    });
    if (!response.ok) throw await toHttpError(response);
    return { ok: true, message: '连接成功，模型可用。', model: config.model };
  } catch (e) {
    const msg = e instanceof ChatError ? e.message : toNetworkError(e).message;
    return { ok: false, message: msg };
  } finally {
    clearTimeout(timeout);
  }
}

/** ── 错误工具函数 ── */

function toNetworkError(e: unknown): ChatError {
  if (e instanceof Error && e.name === 'AbortError') return new ChatError('请求超时，请检查网络或稍后重试。');
  return new ChatError('网络请求失败，请检查网络连接。');
}

async function toHttpError(response: Response): Promise<ChatError> {
  let detail = '';
  try {
    const j = (await response.json()) as { error?: { message?: string } };
    detail = j?.error?.message ?? '';
  } catch {
    // 忽略解析失败
  }
  const map: Record<number, string> = {
    401: 'API Key 无效或未授权（401）。',
    403: 'API Key 无权访问该模型（403）。',
    404: '接口路径不存在（404），请检查 Base URL。',
    429: '请求过于频繁，请稍后重试（429）。',
  };
  const base = map[response.status] ?? `AI 服务返回错误（HTTP ${response.status}）。`;
  return new ChatError(detail ? `${base} ${detail}` : base, response.status);
}
