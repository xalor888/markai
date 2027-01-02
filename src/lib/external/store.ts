/**
 * ── 对外接口的存储与审计持久化（纯 chrome.storage 读写，不依赖工具执行器） ──
 *
 * 设置页只需要读配置、改配置、查看/清空审计日志；把这些函数与长轮询 runtime 分开，
 * 避免设置页为了读一个开关而把 executeTool 及全部工具执行器打进前端包。
 */

import { AI_STORAGE_KEY } from '@/stores/aiStore';
import type { DeletionProposal } from '@/lib/ai/types';
import {
  EXTERNAL_STORAGE_KEY,
  type ExternalApiConfig,
  type ExternalAuditEntry,
} from '@/lib/features/external';

export const EXTERNAL_AUDIT_KEY = 'markai.external.audit';
/** 审计日志上限：再多就不是"可查"而是"翻不动"，用户要的是最近发生了什么 */
export const AUDIT_LIMIT = 200;

export async function readExternalConfig(): Promise<ExternalApiConfig | null> {
  try {
    const data = await chrome.storage.local.get(EXTERNAL_STORAGE_KEY);
    const raw = data[EXTERNAL_STORAGE_KEY] as Partial<ExternalApiConfig> | undefined;
    if (!raw) return null;
    const bridgePath = typeof raw.bridgePath === 'string' && raw.bridgePath.trim()
      ? raw.bridgePath.trim()
      : undefined;
    return {
      enabled: raw.enabled === true,
      port: typeof raw.port === 'number' && raw.port > 0 && raw.port < 65536 ? raw.port : 8787,
      token: typeof raw.token === 'string' ? raw.token : '',
      allowWrites: raw.allowWrites === true,
      ...(bridgePath ? { bridgePath } : {}),
    };
  } catch {
    return null;
  }
}

export async function writeExternalConfig(config: ExternalApiConfig): Promise<void> {
  await chrome.storage.local.set({ [EXTERNAL_STORAGE_KEY]: config });
}

export async function readAudit(): Promise<ExternalAuditEntry[]> {
  try {
    const data = await chrome.storage.local.get(EXTERNAL_AUDIT_KEY);
    const list = data[EXTERNAL_AUDIT_KEY];
    return Array.isArray(list) ? (list as ExternalAuditEntry[]) : [];
  } catch {
    return [];
  }
}

export async function appendAudit(entry: ExternalAuditEntry): Promise<void> {
  const list = await readAudit();
  const next = [entry, ...list].slice(0, AUDIT_LIMIT);
  try {
    await chrome.storage.local.set({ [EXTERNAL_AUDIT_KEY]: next });
  } catch {
    // 日志写不进去不能影响调用本身：审计是"可查"，不是"准入条件"
  }
}

export async function clearAudit(): Promise<void> {
  await chrome.storage.local.remove(EXTERNAL_AUDIT_KEY);
}

/**
 * 外部删除提议落进**与聊天同一条队列**。
 *
 * 不调用 aiStore：background 里没有 UI store 的完整生命周期（跨窗口合并、
 * 墓碑、预算裁剪都在 `_persist` 里）。这里只做最小、可并发安全的合并写：
 * 读 → 按 bookmarkId 去重（终态不被 pending 覆盖）→ 写。
 */
export async function enqueueExternalDeletions(proposals: DeletionProposal[]): Promise<number> {
  if (proposals.length === 0) return 0;
  try {
    const data = await chrome.storage.local.get(AI_STORAGE_KEY);
    const saved = (data[AI_STORAGE_KEY] ?? {}) as Record<string, unknown>;
    const existing = Array.isArray(saved.pendingDeletions)
      ? (saved.pendingDeletions as DeletionProposal[])
      : [];
    const byBookmark = new Map(existing.map((p) => [p.bookmarkId, p]));
    let added = 0;
    for (const p of proposals) {
      const prev = byBookmark.get(p.bookmarkId);
      // 已经执行/放弃的项不因外部再次提议而复活
      if (prev && (prev.status === 'executed' || prev.status === 'declined')) continue;
      if (!prev) added++;
      byBookmark.set(p.bookmarkId, p);
    }
    await chrome.storage.local.set({
      [AI_STORAGE_KEY]: { ...saved, pendingDeletions: [...byBookmark.values()] },
    });
    return added;
  } catch {
    return 0;
  }
}
