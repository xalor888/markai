/**
 * ── 远端语义向量（OpenAI 兼容 /embeddings）──
 *
 * 真正的语义搜索路径：调用已配置的 OpenAI 兼容 `/embeddings` 端点
 * （如 OpenAI `text-embedding-3-large`、智谱 `embedding-3`、Ollama `bge-m3`
 * 或任意兼容端点的自定义模型）。
 *
 * 本地路径仅做「关键词扩展」（特征哈希 + 同义词表），不理解语义；
 * 只有启用这里的远端 Embedding 服务后，搜索才具备真正的跨词/跨语言语义理解。
 * 一旦远端失败（401/超时/断网），查询立即降级回本地关键词扩展——
 * 搜索绝不因为外部服务不可用而中断。
 *
 * 远端与本地向量、以及不同模型/不同维度的向量均不可混用：
 * 模型 ID 与维度作为指纹写入索引 manifest，任何一项变更都会触发整库重建。
 */

import type { BookmarkEmbedInput } from './local-embed';
import type { Embedder } from './index';

/** 默认远端 Embedding 模型（OpenAI 强模型，中文与短标题召回明显优于 text-embedding-3-small） */
export const DEFAULT_REMOTE_EMBED_MODEL = 'text-embedding-3-large';

/** 模型名长度上限与允许字符集（兼容 OpenAI / HuggingFace / Ollama / 代理前缀格式） */
export const MAX_EMBED_MODEL_NAME_LENGTH = 128;
const EMBED_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

/** 向量维度合法范围：防止空向量或异常超大响应撑爆存储 */
export const MIN_EMBED_DIM = 1;
export const MAX_EMBED_DIM = 8192;

/** 远端每批上限：OpenAI 兼容端点普遍限制 64 条左右 */
export const REMOTE_BATCH_SIZE = 64;

/** 交互式单次查询的默认超时：不能让用户搜一个词等 15 秒 */
export const DEFAULT_QUERY_TIMEOUT_MS = 2_500;

export interface ProviderEmbedPreset {
  defaultModel: string;
  recommended: string[];
}

/** 按服务商推荐的强 Embedding 模型（非白名单：用户仍可填任意合法模型名） */
export const PROVIDER_EMBED_MODELS: Record<string, ProviderEmbedPreset> = {
  openai: {
    defaultModel: 'text-embedding-3-large',
    recommended: ['text-embedding-3-large', 'text-embedding-3-small'],
  },
  zhipu: {
    defaultModel: 'embedding-3',
    recommended: ['embedding-3', 'embedding-2'],
  },
  ollama: {
    defaultModel: 'bge-m3',
    recommended: ['bge-m3', 'qwen3-embedding', 'nomic-embed-text', 'mxbai-embed-large'],
  },
  deepseek: {
    defaultModel: 'text-embedding-3-large',
    recommended: ['text-embedding-3-large', 'bge-m3', 'BAAI/bge-large-zh-v1.5'],
  },
  moonshot: {
    defaultModel: 'text-embedding-3-large',
    recommended: ['text-embedding-3-large', 'bge-m3', 'BAAI/bge-large-zh-v1.5'],
  },
  'opencode-go': {
    defaultModel: 'text-embedding-3-large',
    recommended: ['text-embedding-3-large', 'bge-m3'],
  },
  custom: {
    defaultModel: 'text-embedding-3-large',
    recommended: ['text-embedding-3-large', 'bge-m3', 'Qwen/Qwen3-Embedding-8B', 'BAAI/bge-large-zh-v1.5'],
  },
};

export function defaultRemoteEmbedModelForProvider(providerId?: string): string {
  if (providerId && PROVIDER_EMBED_MODELS[providerId]) {
    return PROVIDER_EMBED_MODELS[providerId]!.defaultModel;
  }
  return DEFAULT_REMOTE_EMBED_MODEL;
}

export function recommendedEmbedModelsForProvider(providerId?: string): string[] {
  if (providerId && PROVIDER_EMBED_MODELS[providerId]) {
    return [...PROVIDER_EMBED_MODELS[providerId]!.recommended];
  }
  return [...PROVIDER_EMBED_MODELS.custom!.recommended];
}

/** 校验用户自定义的 Embedding 模型名（空串视为「使用服务商默认」） */
export function validateEmbedModelName(
  raw: string,
): { ok: true; model: string } | { ok: false; reason: string } {
  const model = raw.trim();
  if (!model) return { ok: true, model: '' };
  if (model.length > MAX_EMBED_MODEL_NAME_LENGTH) {
    return {
      ok: false,
      reason: `Embedding 模型名过长（最多 ${MAX_EMBED_MODEL_NAME_LENGTH} 个字符）`,
    };
  }
  if (!EMBED_MODEL_NAME_RE.test(model)) {
    return {
      ok: false,
      reason: 'Embedding 模型名只能包含字母、数字与 . _ : / @ + -，且不能包含空白字符',
    };
  }
  return { ok: true, model };
}

/** 校验可选的期望输出维度（undefined / null / '' 表示使用模型原生维度） */
export function validateEmbedDimensions(
  raw: number | string | undefined | null,
): { ok: true; dimensions?: number } | { ok: false; reason: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true };
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < MIN_EMBED_DIM || num > MAX_EMBED_DIM) {
    return {
      ok: false,
      reason: `向量维度必须是 ${MIN_EMBED_DIM}–${MAX_EMBED_DIM} 之间的整数`,
    };
  }
  return { ok: true, dimensions: num };
}

/** 本机地址（如 Ollama）通常无需 API Key */
export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export interface RemoteEmbedConfig {
  baseUrl: string;
  apiKey: string;
  /** 模型名；留空时按 providerId 选择推荐强模型 */
  model?: string;
  /** 服务商 ID（openai / zhipu / ollama / custom 等），用于推导默认模型 */
  providerId?: string;
  /** 可选输出维度（如 OpenAI text-embedding-3-large 支持 1024/1536/3072）；校验返回维度与之严格一致 */
  dimensions?: number;
}

export interface RemoteRequestOptions {
  fetchImpl?: typeof fetch;
  /** 建索引时的批量请求超时（默认 15s） */
  timeoutMs?: number;
  /** 交互式单次查询超时（默认 2.5s，超时立刻降级到本地关键词扩展） */
  queryTimeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 401/403 时回调：调用方据此把设置里的开关关掉并提示 */
  onDisabled?: (reason: string) => void;
}

export class RemoteEmbedError extends Error {
  readonly disabled: boolean;
  readonly status?: number;

  constructor(message: string, options: { disabled?: boolean; status?: number } = {}) {
    super(message);
    this.name = 'RemoteEmbedError';
    this.disabled = options.disabled ?? false;
    this.status = options.status;
  }
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: unknown; index?: number }>;
  error?: { message?: string };
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function resolveRemoteEmbedModel(config: Pick<RemoteEmbedConfig, 'model' | 'providerId'>): string {
  const custom = config.model?.trim();
  return custom || defaultRemoteEmbedModelForProvider(config.providerId);
}

/** 构造远端 Embedder 稳定标识（若显式指定了输出维度则一并编入，确保改维度也触发整库重建） */
export function remoteEmbedderId(model: string, dimensions?: number): string {
  return dimensions ? `remote:${model}#${dimensions}d` : `remote:${model}`;
}

function validVectors(
  raw: unknown,
  expected: number,
  expectedDim?: number,
): { ok: true; vectors: number[][] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: '向量响应缺少 data 数组' };
  const rows = raw as Array<{ embedding?: unknown; index?: number }>;
  const sorted = rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => (a.row.index ?? a.i) - (b.row.index ?? b.i))
    .map(({ row }) => row.embedding);
  if (sorted.length !== expected) {
    return { ok: false, reason: `向量条数不匹配：期望 ${expected}，实际 ${sorted.length}` };
  }
  const out: number[][] = [];
  let dim = expectedDim ?? 0;
  for (const embedding of sorted) {
    if (!Array.isArray(embedding) || embedding.length < MIN_EMBED_DIM || embedding.length > MAX_EMBED_DIM) {
      return {
        ok: false,
        reason: `向量维度越界（允许 ${MIN_EMBED_DIM}–${MAX_EMBED_DIM}，实际 ${Array.isArray(embedding) ? embedding.length : 0}）`,
      };
    }
    if (!embedding.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      return { ok: false, reason: '向量包含非有限数值（NaN/Infinity）' };
    }
    if (dim === 0) dim = embedding.length;
    else if (embedding.length !== dim) {
      return { ok: false, reason: `远端向量维度不一致：期望 ${dim}，实际 ${embedding.length}` };
    }
    out.push(embedding as number[]);
  }
  return { ok: true, vectors: out };
}

/**
 * 请求一批向量。
 *
 * 返回而不是抛错的理由：调用方需要区分「可以重试」与「必须停用」。
 * 401/403 不重试（Key 无效，重试只会更慢）；429/5xx 与网络错误按指数退避。
 */
export async function requestEmbeddings(
  texts: string[],
  config: RemoteEmbedConfig,
  options: RemoteRequestOptions = {},
): Promise<{ ok: true; vectors: number[][] } | { ok: false; reason: string; disabled: boolean; status?: number }> {
  if (texts.length === 0) return { ok: true, vectors: [] };
  const baseUrl = config.baseUrl.trim();
  const apiKey = config.apiKey.trim();
  if (!baseUrl || (!apiKey && !isLocalEndpoint(baseUrl))) {
    return { ok: false, reason: '未配置 Base URL 或 API Key', disabled: false };
  }

  const rawModel = resolveRemoteEmbedModel(config);
  const modelCheck = validateEmbedModelName(rawModel);
  if (!modelCheck.ok || !modelCheck.model) {
    return {
      ok: false,
      reason: modelCheck.ok ? '未指定 Embedding 模型名' : modelCheck.reason,
      disabled: false,
    };
  }
  const dimCheck = validateEmbedDimensions(config.dimensions);
  if (!dimCheck.ok) {
    return { ok: false, reason: dimCheck.reason, disabled: false };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRetries = options.maxRetries ?? 2;
  const sleep = options.sleep ?? defaultSleep;
  const model = modelCheck.model;
  const url = `${baseUrl.replace(/\/+$/, '')}/embeddings`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const payload: Record<string, unknown> = { model, input: texts };
  if (dimCheck.dimensions) payload.dimensions = dimCheck.dimensions;

  let lastReason = '远端向量请求失败';
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) await sleep(400 * 2 ** (attempt - 1));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          disabled: true,
          status: response.status,
          reason: `向量服务拒绝认证（${response.status}）：请检查 API Key，或关闭远端语义搜索`,
        };
      }
      if (response.status === 429 || response.status >= 500) {
        lastReason = `向量服务暂时不可用（${response.status}）`;
        continue;
      }
      if (!response.ok) {
        return { ok: false, reason: `向量服务返回 ${response.status}`, disabled: false, status: response.status };
      }
      const json = (await response.json()) as EmbeddingResponse;
      const checked = validVectors(json.data, texts.length, dimCheck.dimensions);
      if (!checked.ok) {
        return { ok: false, reason: json.error?.message || checked.reason, disabled: false };
      }
      return { ok: true, vectors: checked.vectors };
    } catch (error) {
      clearTimeout(timer);
      const aborted = controller.signal.aborted;
      lastReason = aborted
        ? `向量请求超时（${timeoutMs}ms）`
        : `向量请求失败：${error instanceof Error ? error.message : String(error)}`;
      if (aborted) break; // 超时重试只会继续拖慢搜索
    }
  }
  return { ok: false, reason: lastReason, disabled: false };
}

/** 构造发往远端 Embedding 模型的书签文本：给短标题补足分类与 URL 上下文 */
export function formatBookmarkForEmbedding(input: BookmarkEmbedInput): string {
  const parts: string[] = [];
  if (input.title?.trim()) parts.push(input.title.trim());
  if (input.path?.trim()) parts.push(`分类: ${input.path.trim()}`);
  if (input.url?.trim()) parts.push(input.url.trim());
  return parts.join('\n');
}

/** 远端 Embedder：按批请求，任何失败都以 RemoteEmbedError 交给上层决定降级 */
export class RemoteEmbedder implements Embedder {
  readonly id: string;
  readonly model: string;
  readonly requestedDimensions?: number;
  dim = 0;
  private readonly config: RemoteEmbedConfig;
  private readonly options: RemoteRequestOptions;
  private disabled = false;

  constructor(config: RemoteEmbedConfig, options: RemoteRequestOptions = {}) {
    const resolvedModel = resolveRemoteEmbedModel(config);
    const modelCheck = validateEmbedModelName(resolvedModel);
    if (!modelCheck.ok || !modelCheck.model) {
      throw new RemoteEmbedError(modelCheck.ok ? '未指定 Embedding 模型名' : modelCheck.reason);
    }
    const dimCheck = validateEmbedDimensions(config.dimensions);
    if (!dimCheck.ok) {
      throw new RemoteEmbedError(dimCheck.reason);
    }
    this.model = modelCheck.model;
    this.requestedDimensions = dimCheck.dimensions;
    this.config = { ...config, model: this.model, dimensions: dimCheck.dimensions };
    this.options = options;
    this.id = remoteEmbedderId(this.model, dimCheck.dimensions);
    this.dim = dimCheck.dimensions ?? 0;
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  private async embed(texts: string[], overrideOptions?: Partial<RemoteRequestOptions>): Promise<number[][]> {
    if (this.disabled) throw new RemoteEmbedError('远端语义向量已停用', { disabled: true });
    const result = await requestEmbeddings(texts, this.config, { ...this.options, ...overrideOptions });
    if (!result.ok) {
      if (result.disabled) {
        this.disabled = true;
        this.options.onDisabled?.(result.reason);
      }
      throw new RemoteEmbedError(result.reason, { disabled: result.disabled, status: result.status });
    }
    const first = result.vectors[0];
    if (!first) throw new RemoteEmbedError('向量响应为空');
    if (this.dim === 0) this.dim = first.length;
    for (const vector of result.vectors) {
      if (vector.length !== this.dim) {
        throw new RemoteEmbedError(`远端向量维度不一致：${this.dim} vs ${vector.length}`);
      }
    }
    return result.vectors;
  }

  async embedBookmarks(inputs: BookmarkEmbedInput[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < inputs.length; i += REMOTE_BATCH_SIZE) {
      const batch = inputs.slice(i, i + REMOTE_BATCH_SIZE);
      const texts = batch.map((input) => formatBookmarkForEmbedding(input));
      out.push(...(await this.embed(texts)));
    }
    return out;
  }

  async embedQuery(query: string): Promise<number[]> {
    // 交互式搜索查询：短超时、不重试，失败立刻交给上层降级到本地关键词扩展
    const [vector] = await this.embed([query], {
      timeoutMs: this.options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
      maxRetries: 0,
    });
    if (!vector) throw new RemoteEmbedError('查询向量为空');
    return vector;
  }
}
