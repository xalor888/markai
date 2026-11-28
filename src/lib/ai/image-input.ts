/**
 * ── 聊天图片输入：压缩、校验、转成 API 多模态片段 ──
 *
 * 三条约束：
 *  1. **体积**：图片会随消息落进 `chrome.storage.local`（整份配额 10 MiB），
 *     聊天预算只有 6 MiB。原图（4–8 MB）一张就能把对话记录挤爆，
 *     所以进内存前必须先压到长边 1024、体积 300KB 以内。
 *  2. **条数**：一轮最多 3 张。再多既超预算，模型也看不过来。
 *  3. **协议**：只发 OpenAI 兼容的 `image_url`（data URL 内联）。
 *     不发 base64 顶层字段、不发 Anthropic 的 `source`——那些端点会 400。
 *
 * 压缩失败/格式不支持时**明确报错**，不静默换成"图片已附带"的假象。
 */
import { compressImageFile, dataUrlByteLength } from '@/lib/ui/image-upload';
import { lookupActiveModel } from '@/lib/models/runtime';
import type { VisionSupport } from './types';

/** 聊天图片长边上限：够看清截图里的字，又不至于把预算吃光 */
export const CHAT_IMAGE_MAX_EDGE = 1024;
/** 单张上限：3 张 × 300KB ≈ 900KB，落在 6 MiB 聊天预算内 */
export const CHAT_IMAGE_MAX_BYTES = 300 * 1024;
/** 一轮最多几张 */
export const CHAT_IMAGE_MAX_COUNT = 3;
/**
 * 只有图片、没有文字时补的那句话。
 *
 * 单独导出是为了让「模型不支持视觉」的降级能认出它：
 * 这句话不是用户写的，去图重发时不能把它当成"用户还有文字"的证据。
 */
export const IMAGE_ONLY_PROMPT = '请看这张图片，并结合我的书签库回答。';

export interface ChatImage {
  id: string;
  /** `data:image/webp;base64,...` */
  dataUrl: string;
  /** 原始文件名（只用于界面展示与历史占位，不发给模型） */
  name: string;
  /** 压缩后的像素尺寸，用于界面预留高度、避免加载时跳动 */
  width: number;
  height: number;
}

/** OpenAI 兼容的多模态内容片段 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

function imageSizeOf(dataUrl: string): { width: number; height: number } {
  // 压缩函数按最长边等比缩放；这里不需要真实解码，只给界面一个稳定比例。
  return { width: CHAT_IMAGE_MAX_EDGE, height: CHAT_IMAGE_MAX_EDGE };
}

/** 读图片的真实宽高（用于气泡里的比例占位）；失败时退回方形 */
async function measure(dataUrl: string): Promise<{ width: number; height: number }> {
  if (typeof Image === 'undefined') return imageSizeOf(dataUrl);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 1, height: img.naturalHeight || 1 });
    img.onerror = () => resolve(imageSizeOf(dataUrl));
    img.src = dataUrl;
  });
}

let imageSeq = 0;

/**
 * 把用户选中的文件压成可发送的图片。
 *
 * 返回 `null` 表示这张不能收（非图片 / 压缩后仍超限），调用方据此提示，
 * 不要把它当成"加进去了但看不见"。
 */
export async function prepareChatImage(file: File): Promise<ChatImage | null> {
  if (!file.type.startsWith('image/')) return null;
  let dataUrl: string;
  try {
    dataUrl = await compressImageFile(file, {
      maxEdge: CHAT_IMAGE_MAX_EDGE,
      maxBytes: CHAT_IMAGE_MAX_BYTES,
    });
  } catch {
    return null;
  }
  if (dataUrlByteLength(dataUrl) > CHAT_IMAGE_MAX_BYTES) return null;
  const size = await measure(dataUrl);
  imageSeq += 1;
  return {
    id: `img-${Date.now().toString(36)}-${imageSeq}`,
    dataUrl,
    name: file.name || '粘贴的图片',
    ...size,
  };
}

/**
 * 拼成一条 user 消息的内容。
 *
 * 纯文本时返回字符串（保持与旧端点/旧测试的兼容）；带图片时才用数组，
 * 且**文本在前**：部分网关只读第一个 text 片段来生成会话标题。
 */
export function buildUserContent(text: string, images?: readonly ChatImage[]): string | ContentPart[] {
  if (!images || images.length === 0) return text;
  const parts: ContentPart[] = [];
  if (text) parts.push({ type: 'text', text });
  for (const image of images) {
    parts.push({ type: 'image_url', image_url: { url: image.dataUrl, detail: 'auto' } });
  }
  // 只有图片没有文字：给模型一句明确的任务，避免它回"你想让我做什么"
  if (!text) parts.unshift({ type: 'text', text: IMAGE_ONLY_PROMPT });
  return parts;
}

/** 历史里不再重发的图片，用一行文字保留"当时附过图"的事实 */
export function imagePlaceholder(images: readonly ChatImage[]): string {
  return images.map((i) => `[附图：${i.name}]`).join(' ');
}

/** 从消息里取可发送的图片（老版本数据没有该字段） */
export function imagesOf(message: { images?: ChatImage[] }): ChatImage[] {
  return Array.isArray(message.images) ? message.images.filter((i) => !!i?.dataUrl) : [];
}

/** content 里的纯文本（数组形态时拼接 text 片段；没有文字返回空串） */
export function contentText(content: string | ContentPart[] | null | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/** content 里有几张图 */
export function contentImageCount(content: string | ContentPart[] | null | undefined): number {
  if (!content || typeof content === 'string') return 0;
  return content.filter((p) => p.type === 'image_url').length;
}

/**
 * 这条 content 是不是「只有图片」。
 *
 * `buildUserContent` 会给纯图消息补一句 `IMAGE_ONLY_PROMPT`，所以不能只看
 * `contentText()` 是否为空——那句提示不是用户写的，不能当作"还有文字可发"。
 */
export function isImageOnlyContent(content: string | ContentPart[] | null | undefined): boolean {
  if (contentImageCount(content) === 0) return false;
  const text = contentText(content).trim();
  return !text || text === IMAGE_ONLY_PROMPT;
}

/**
 * 400 是否属于「这个模型不认图片」。
 *
 * 各家的措辞不统一（invalid content type / image_url not supported /
 * multimodal not supported / expected string），但都围绕 content 与 image。
 * **只有 400 才走这条降级**：401 是 key 错、429 是限流、5xx 是服务端，
 * 把它们当"不支持视觉"去掉图片重发，只会掩盖真正的原因并浪费一次请求。
 */
export function isVisionUnsupportedError(status: number | undefined, message: string): boolean {
  if (status !== 400) return false;
  return /image|vision|multimodal|content[\s_-]*type|content[\s_-]*parts?|expected\s+string/i.test(message);
}

/** 去掉 content 里的所有图片片段，只留文字；没有文字时返回 null */
export function stripImagesFromContent(
  content: string | ContentPart[] | null | undefined,
): string | ContentPart[] | null {
  if (!content || typeof content === 'string') return content ?? null;
  const text = contentText(content).trim();
  // 纯图消息里的那句自动提示不能留下来：去掉图之后它就在要求模型看一张不存在的图
  return text && text !== IMAGE_ONLY_PROMPT ? contentText(content) : null;
}

/**
 * 为「模型不支持视觉」准备一份去掉图片的消息副本。
 *
 * 返回 `null` 表示没有任何消息真的带图——调用方据此判定"这次 400 不是图片引起的"，
 * 不要盲目重发。只处理 user 消息：assistant/tool 永远不该出现图片片段。
 */
export function degradeImagesForRetry<T extends { role: string; content: string | ContentPart[] | null }>(
  messages: readonly T[],
): T[] | null {
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== 'user' || contentImageCount(m.content) === 0) return m;
    changed = true;
    // 只有图片没有文字时不能发空 content：留一句说明，让模型知道这里原本有图
    return { ...m, content: stripImagesFromContent(m.content) ?? '[图片已省略]' };
  });
  return changed ? out : null;
}

/**
 * 这个请求到底会不会带图。
 *
 * 优先级：用户显式声明 > 模型目录的 `attachment` > 未知。
 * 返回 `'unknown'` 时调用方仍会发图，并在 400 时走一次降级——
 * 这是「猜错也只是多花一次请求」的兜底，不是能力判断。
 */
export function resolveVisionSupport(
  declared: VisionSupport | undefined,
  modelId: string,
): 'supported' | 'unsupported' | 'unknown' {
  if (declared === 'supported') return 'supported';
  if (declared === 'unsupported') return 'unsupported';
  const model = lookupActiveModel(modelId);
  // 目录没预热或查不到该模型：不臆断，交给 400 降级兜底
  if (!model) return 'unknown';
  return model.attachment ? 'supported' : 'unsupported';
}

