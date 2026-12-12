/**
 * 搜索索引装配（本地关键词扩展 + 可选远端语义 Embedding）。
 *
 * 入口挂载时调用一次：先注册检索器（索引没建好也不会让搜索框失效），
 * 再异步建索引。`installSemanticSearch()` 本身不 await——首次建索引要遍历
 * 整棵树并分批处理，阻塞入口会让侧边栏打开就卡住。
 *
 * 两条路径如实区分：
 *  · 默认本地路径：384 维确定性特征哈希 + 同义词表（关键词扩展，离线、毫秒级，不理解语义）；
 *  · 可选远端路径：调用已配置的 OpenAI 兼容 `/embeddings` 服务（真正的语义搜索）；
 *    任何远端异常/超时都会立刻降级回本地关键词扩展，绝不拖慢或打挂搜索框。
 */

import { registerSemanticSearcher, type SemanticHit, type SemanticSearchOptions } from '@/lib/features/semantic';
import { normalizeBaseUrl, resolveConfig } from '@/lib/providers';
import type { AIConfig } from '@/lib/ai/types';
import {
  SemanticIndex,
  createChromeStore,
  localEmbedder,
  STORAGE_BUDGET_BYTES,
  type Embedder,
  type IndexEntry,
} from './index';
import { fuseSearch, setActiveSearchMode, type SearchEngineMode } from './search';
import {
  RemoteEmbedder,
  RemoteEmbedError,
  isLocalEndpoint,
  resolveRemoteEmbedModel,
  validateEmbedDimensions,
  validateEmbedModelName,
  type RemoteEmbedConfig,
} from './remote-embed';
import {
  readSemanticSettings,
  writeSemanticSettings,
  normalizeSemanticSettings,
  SEMANTIC_SETTINGS_KEY,
  type SemanticSettings,
} from './settings';

type BNode = chrome.bookmarks.BookmarkTreeNode;

export interface SemanticStatus {
  ready: boolean;
  building: boolean;
  count: number;
  degradedCount: number;
  bytes: number;
  updatedAt: number;
  model: string;
  dim: number;
  mode: SearchEngineMode;
  progress: number;
  note?: string;
}

const initialStatus: SemanticStatus = {
  ready: false,
  building: false,
  count: 0,
  degradedCount: 0,
  bytes: 0,
  updatedAt: 0,
  model: localEmbedder.id,
  dim: localEmbedder.dim,
  mode: 'keyword-expansion',
  progress: 0,
  note: '本地关键词扩展索引尚未建立。',
};

let status: SemanticStatus = { ...initialStatus };
const statusListeners = new Set<(next: SemanticStatus) => void>();

export function getSemanticStatus(): SemanticStatus {
  return { ...status };
}

export function subscribeSemanticStatus(listener: (next: SemanticStatus) => void): () => void {
  statusListeners.add(listener);
  listener({ ...status });
  return () => statusListeners.delete(listener);
}

function setStatus(patch: Partial<SemanticStatus>): void {
  status = { ...status, ...patch };
  for (const listener of statusListeners) listener({ ...status });
}

function modeForModel(model: string): SearchEngineMode {
  return model.startsWith('remote:') ? 'remote-semantic' : 'keyword-expansion';
}

function statusFromIndex(target: SemanticIndex): SemanticStatus {
  const manifest = target.manifest;
  const mode = modeForModel(target.modelId);
  return {
    ready: target.ready,
    building: false,
    count: target.count,
    degradedCount: manifest?.degradedCount ?? 0,
    bytes: manifest?.bytes ?? 0,
    updatedAt: manifest?.updatedAt ?? 0,
    model: target.modelId,
    dim: manifest?.dim ?? 0,
    mode,
    progress: 1,
    note: undefined,
  };
}

/* ── 环境 ── */

function hasChromeBookmarks(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.bookmarks);
}

async function readTreeRoots(): Promise<BNode[]> {
  const tree = await chrome.bookmarks.getTree();
  return tree[0]?.children ?? [];
}

async function readRemoteConfig(
  settings: SemanticSettings,
): Promise<{ ok: true; config: RemoteEmbedConfig } | { ok: false; reason: string }> {
  try {
    const data = await chrome.storage.local.get('markai.config');
    const aiConfig = resolveConfig((data['markai.config'] as Partial<AIConfig> | undefined) ?? null);
    const baseUrl = normalizeBaseUrl(settings.remoteBaseUrl) || aiConfig.baseUrl;
    const apiKey = aiConfig.apiKey.trim();
    if (!baseUrl) {
      return { ok: false, reason: '远端语义搜索未启用：缺少 Base URL，已使用本地关键词扩展。' };
    }
    if (!apiKey && !isLocalEndpoint(baseUrl)) {
      return { ok: false, reason: '远端语义搜索未启用：缺少 API Key，已使用本地关键词扩展。' };
    }
    const model = resolveRemoteEmbedModel({
      model: settings.remoteModel,
      providerId: aiConfig.providerId,
    });
    const modelCheck = validateEmbedModelName(model);
    if (!modelCheck.ok || !modelCheck.model) {
      return {
        ok: false,
        reason: `远端语义搜索未启用：${modelCheck.ok ? '未指定模型名' : modelCheck.reason}，已使用本地关键词扩展。`,
      };
    }
    const dimCheck = validateEmbedDimensions(settings.remoteDimensions);
    if (!dimCheck.ok) {
      return {
        ok: false,
        reason: `远端语义搜索未启用：${dimCheck.reason}，已使用本地关键词扩展。`,
      };
    }
    return {
      ok: true,
      config: {
        baseUrl,
        apiKey,
        providerId: aiConfig.providerId,
        model: modelCheck.model,
        ...(dimCheck.dimensions ? { dimensions: dimCheck.dimensions } : {}),
      },
    };
  } catch {
    return { ok: false, reason: '读取远端语义配置失败，已使用本地关键词扩展。' };
  }
}

function configSignature(settings: SemanticSettings, remoteConfig?: RemoteEmbedConfig): string {
  if (!settings.remoteEmbed || !remoteConfig) return `local:${localEmbedder.id}`;
  return `remote:${remoteConfig.baseUrl}|${remoteConfig.model ?? ''}|${remoteConfig.dimensions ?? ''}`;
}

/* ── 索引生命周期 ── */

let index: SemanticIndex | null = null;
let embedderRef: Embedder = localEmbedder;
let activeSignature = `local:${localEmbedder.id}`;
let bootstrapPromise: Promise<void> | null = null;
/** 构建进行中又收到"必须重建"（切换模式/模型）时，等当前轮结束后再跑一轮 */
let forceQueued = false;
let buildAbort: AbortController | null = null;
let installed = false;
let listenersInstalled = false;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
const queryCache = new Map<string, number[]>();

function disposeBuild(): void {
  buildAbort?.abort();
  buildAbort = null;
}

async function rebuildWith(target: SemanticIndex, roots: BNode[], remote: boolean): Promise<boolean> {
  disposeBuild();
  const controller = new AbortController();
  buildAbort = controller;
  setStatus({
    building: true,
    ready: false,
    mode: remote ? 'remote-semantic' : 'keyword-expansion',
    model: target.modelId,
    progress: 0,
    note: remote ? `正在用远端语义模型（${target.modelId.slice('remote:'.length)}）建立索引…` : '正在建立本地关键词扩展索引…',
  });
  try {
    await target.rebuild(roots, {
      budget: STORAGE_BUDGET_BYTES,
      signal: controller.signal,
      onProgress: (progress) => setStatus({ progress }),
    });
    index = target;
    queryCache.clear();
    setActiveSearchMode(modeForModel(target.modelId));
    setStatus(statusFromIndex(target));
    return true;
  } catch (error) {
    if (controller.signal.aborted) {
      setStatus({ building: false, note: '索引构建已取消。' });
      return false;
    }
    throw error;
  } finally {
    if (buildAbort === controller) buildAbort = null;
  }
}

async function chooseEmbedder(): Promise<{
  embedder: Embedder;
  remote: boolean;
  signature: string;
  note?: string;
}> {
  const settings = await readSemanticSettings();
  if (!settings.remoteEmbed) {
    return {
      embedder: localEmbedder,
      remote: false,
      signature: configSignature(settings),
    };
  }
  const resolved = await readRemoteConfig(settings);
  if (!resolved.ok) {
    return {
      embedder: localEmbedder,
      remote: false,
      signature: `local:${localEmbedder.id}`,
      note: resolved.reason,
    };
  }
  const remote = new RemoteEmbedder(resolved.config, {
    onDisabled: (reason) => {
      // 401/403 立即停用：继续重试只会让每次搜索都多等一个超时
      void writeSemanticSettings({ remoteEmbed: false });
      setStatus({ note: reason });
    },
  });
  return {
    embedder: remote,
    remote: true,
    signature: configSignature(settings, resolved.config),
  };
}

async function bootstrap(forceRebuild = false): Promise<void> {
  if (bootstrapPromise) {
    if (!forceRebuild) return bootstrapPromise;
    forceQueued = true;
    try {
      await bootstrapPromise;
    } catch {
      // 当前轮的错误已由它自己的 catch 处理；这里只负责排队下一轮
    }
    if (!forceQueued) return;
    forceQueued = false;
    return bootstrap(true);
  }
  if (!hasChromeBookmarks()) return;
  bootstrapPromise = (async () => {
    const roots = await readTreeRoots();
    const chosen = await chooseEmbedder();
    if (chosen.note) setStatus({ note: chosen.note });

    if (chosen.remote) {
      const remoteIndex = new SemanticIndex(createChromeStore(), chosen.embedder);
      if (!forceRebuild) {
        try {
          if (await remoteIndex.load()) {
            index = remoteIndex;
            embedderRef = chosen.embedder;
            activeSignature = chosen.signature;
            setActiveSearchMode('remote-semantic');
            setStatus(statusFromIndex(remoteIndex));
            void syncIndex();
            return;
          }
        } catch {
          // 读旧索引失败不值得单独提示：直接重建即可
        }
      }
      try {
        const ok = await rebuildWith(remoteIndex, roots, true);
        if (ok) {
          /*
           * 远端索引可能建得比较久，期间用户把开关关掉了。
           * 以**最新设置**为准：关掉就继续走下面的本地重建，
           * 不把一个用户已经拒绝的远端索引留在磁盘上。
           */
          const latest = await readSemanticSettings();
          if (latest.remoteEmbed) {
            embedderRef = chosen.embedder;
            activeSignature = chosen.signature;
            return;
          }
          setStatus({ note: '已关闭远端语义搜索，正在改用本地关键词扩展索引…' });
        } else {
          return; // 用户取消：保留旧索引，不再往下重建成本地
        }
      } catch (error) {
        if (error instanceof RemoteEmbedError && error.disabled) {
          await writeSemanticSettings({ remoteEmbed: false });
        }
        setStatus({
          note: `远端语义服务不可用，已降级为本地关键词扩展：${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    // 本地关键词扩展路径（默认，也是远端失败后的降级路径）
    const localIndex = new SemanticIndex(createChromeStore(), localEmbedder);
    if (!forceRebuild) {
      try {
        if (await localIndex.load()) {
          index = localIndex;
          embedderRef = localEmbedder;
          activeSignature = `local:${localEmbedder.id}`;
          setActiveSearchMode('keyword-expansion');
          setStatus(statusFromIndex(localIndex));
          void syncIndex();
          return;
        }
      } catch {
        // 同远端：损坏的旧索引直接重建
      }
    }
    const ok = await rebuildWith(localIndex, roots, false);
    if (ok) {
      embedderRef = localEmbedder;
      activeSignature = `local:${localEmbedder.id}`;
    }
  })()
    .catch((error) => {
      setStatus({
        building: false,
        note: `索引装配失败：${error instanceof Error ? error.message : String(error)}`,
      });
    })
    .finally(() => {
      bootstrapPromise = null;
    });
  return bootstrapPromise;
}

async function syncIndex(): Promise<void> {
  if (!index || !index.ready || status.building) return;
  try {
    const roots = await readTreeRoots();
    const result = await index.sync(roots, { budget: STORAGE_BUDGET_BYTES });
    if (result.added || result.updated || result.removed) {
      setStatus(statusFromIndex(index));
    }
  } catch (error) {
    if (error instanceof RemoteEmbedError && error.disabled) {
      await writeSemanticSettings({ remoteEmbed: false });
    }
    setStatus({
      note: `索引增量更新失败：${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function scheduleSync(): void {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncIndex();
  }, 600);
}

function installBookmarkListeners(): void {
  if (listenersInstalled || !hasChromeBookmarks()) return;
  listenersInstalled = true;
  chrome.bookmarks.onCreated.addListener(scheduleSync);
  chrome.bookmarks.onRemoved.addListener(scheduleSync);
  chrome.bookmarks.onChanged.addListener(scheduleSync);
  chrome.bookmarks.onMoved.addListener(scheduleSync);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[SEMANTIC_SETTINGS_KEY]) {
      const next = normalizeSemanticSettings(
        changes[SEMANTIC_SETTINGS_KEY].newValue as Partial<SemanticSettings> | undefined,
      );
      void (async () => {
        const resolved = next.remoteEmbed ? await readRemoteConfig(next) : null;
        const nextSig = resolved?.ok ? configSignature(next, resolved.config) : `local:${localEmbedder.id}`;
        if (nextSig === activeSignature) return;
        if (next.remoteEmbed) setStatus({ note: '远端语义配置已变更，正在重建索引…' });
        void bootstrap(true).catch(() => {});
      })();
      return;
    }
    if (changes['markai.config']) {
      void (async () => {
        const settings = await readSemanticSettings();
        if (!settings.remoteEmbed) return;
        const resolved = await readRemoteConfig(settings);
        const nextSig = resolved.ok ? configSignature(settings, resolved.config) : `local:${localEmbedder.id}`;
        if (nextSig === activeSignature) return;
        void bootstrap(true).catch(() => {});
      })();
    }
  });
}

/** 入口调用：注册检索器 + 异步建索引（永不阻塞入口） */
export function installSemanticSearch(): void {
  if (installed) return;
  installed = true;
  registerSemanticSearcher(async (roots, query, opts) => runSemanticSearch(roots, query, opts));
  if (!hasChromeBookmarks()) return;
  installBookmarkListeners();
  void bootstrap();
}

/** 设置页「重建索引」 */
export async function rebuildSemanticIndex(): Promise<void> {
  if (!hasChromeBookmarks()) return;
  if (bootstrapPromise) await bootstrapPromise;
  await bootstrap(true);
}

/** 设置页「取消」：只停当前构建，已落盘的旧索引继续可用 */
export function cancelSemanticBuild(): void {
  disposeBuild();
}

/**
 * 纯检索执行（带远端超时/异常降级到本地关键词扩展，便于单测直接验证）。
 *
 * 远端查询向量失败/超时时，不再直接返回空数组，而是立刻用本地关键词扩展
 * （`localFallback: true`）在已有索引条目上完成检索，保证毫秒级响应不中断。
 */
export async function searchEntriesWithFallback(
  entries: Iterable<IndexEntry>,
  embedder: Embedder,
  query: string,
  opts: SemanticSearchOptions = {},
  cache?: Map<string, number[]>,
): Promise<{ hits: SemanticHit[]; fallbackUsed: boolean }> {
  const q = query.trim();
  if (!q) return { hits: [], fallbackUsed: false };

  const isRemote = embedder.id.startsWith('remote:');
  if (isRemote) {
    const cacheKey = `${embedder.id}:${q.toLowerCase()}`;
    let queryVector = cache?.get(cacheKey);
    if (!queryVector) {
      try {
        queryVector = await embedder.embedQuery(q);
        if (cache) {
          if (cache.size > 32) cache.clear();
          cache.set(cacheKey, queryVector);
        }
      } catch {
        // 远端查询超时或失败：立刻降级到本地关键词扩展，绝不阻塞搜索
        return {
          hits: fuseSearch(entries, q, {
            ...opts,
            localFallback: true,
            requireLexicalAnchor: true,
          }),
          fallbackUsed: true,
        };
      }
    }
    return {
      hits: fuseSearch(entries, q, {
        ...opts,
        queryVector,
        requireLexicalAnchor: false,
      }),
      fallbackUsed: false,
    };
  }

  return {
    hits: fuseSearch(entries, q, {
      ...opts,
      requireLexicalAnchor: true,
    }),
    fallbackUsed: false,
  };
}

/**
 * 检索入口：索引未就绪返回空数组，由 `features/semantic` 的关键词兜底接手。
 * 远端查询失败/超时时立刻降级到本地关键词扩展，绝不抛错把搜索框打挂。
 */
export async function runSemanticSearch(
  _roots: BNode[],
  query: string,
  opts: SemanticSearchOptions = {},
): Promise<SemanticHit[]> {
  if (!query.trim()) return [];
  if (!index || !index.ready) {
    if (hasChromeBookmarks() && !bootstrapPromise && !status.building) void bootstrap();
    return [];
  }
  try {
    const { hits } = await searchEntriesWithFallback(
      index.entries.values(),
      embedderRef,
      query,
      opts,
      queryCache,
    );
    return hits;
  } catch {
    return [];
  }
}
