/**
 * ── 语义搜索自己的设置 ──
 *
 * 为什么独立于 `markai.config`：AI 配置的每个字段都要在 `resolveConfig` 白名单里
 * 再写一遍，漏一个就会出现"设置存了、后台读出来是默认值"。语义搜索的设置放在
 * 自己的 key 里，读写都在这一个文件，不会牵连对话模型配置。
 */

import { validateEmbedDimensions } from './remote-embed';

export const SEMANTIC_SETTINGS_KEY = 'markai.semantic.settings';

export interface SemanticSettings {
  /** 是否开启远端语义搜索（调用 OpenAI 兼容 /embeddings 端点）；关闭时仅使用本地关键词扩展 */
  remoteEmbed: boolean;
  /** 远端 Embedding 模型名；留空表示按当前 AI 服务商选推荐模型（如 OpenAI → text-embedding-3-large） */
  remoteModel: string;
  /** 可选输出维度；undefined 表示使用模型原生维度 */
  remoteDimensions?: number;
  /** 可选自定义 Embedding Base URL；留空表示复用「AI 服务」的 Base URL */
  remoteBaseUrl: string;
}

export const SEMANTIC_DEFAULT_SETTINGS: SemanticSettings = {
  remoteEmbed: false,
  remoteModel: '',
  remoteBaseUrl: '',
};

export function normalizeSemanticSettings(saved?: Partial<SemanticSettings> | null): SemanticSettings {
  const dimCheck = validateEmbedDimensions(saved?.remoteDimensions);
  return {
    remoteEmbed: saved?.remoteEmbed === true,
    remoteModel: typeof saved?.remoteModel === 'string' ? saved.remoteModel.trim() : '',
    ...(dimCheck.ok && dimCheck.dimensions ? { remoteDimensions: dimCheck.dimensions } : {}),
    remoteBaseUrl: typeof saved?.remoteBaseUrl === 'string' ? saved.remoteBaseUrl.trim() : '',
  };
}

export async function readSemanticSettings(): Promise<SemanticSettings> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return { ...SEMANTIC_DEFAULT_SETTINGS };
  try {
    const data = await chrome.storage.local.get(SEMANTIC_SETTINGS_KEY);
    const saved = data[SEMANTIC_SETTINGS_KEY] as Partial<SemanticSettings> | undefined;
    return normalizeSemanticSettings(saved);
  } catch {
    // 存储读失败就按默认（本地关键词扩展）走，搜索本身不受影响
    return { ...SEMANTIC_DEFAULT_SETTINGS };
  }
}

export async function writeSemanticSettings(patch: Partial<SemanticSettings>): Promise<SemanticSettings> {
  const current = await readSemanticSettings();
  const next = normalizeSemanticSettings({ ...current, ...patch });
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [SEMANTIC_SETTINGS_KEY]: next });
  }
  return next;
}
