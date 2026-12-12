/**
 * ── 宠物设置与运行时状态 ──
 *
 * 独立存放于 `markai.pet` / `markai.pet.chatter`，不与 `markai.config` 混淆。
 * 仅保留少量开关与尺寸偏好（enabled / size / chatter / follow），不包含造型编辑字段。
 */
import { create } from 'zustand';
import type { ChatterState } from '@/lib/pet/chatter';

export const PET_STORAGE_KEY = 'markai.pet';
export const PET_CHATTER_KEY = 'markai.pet.chatter';

export type PetSize = 48 | 56 | 72;

export interface PetSettings {
  enabled: boolean;
  size: PetSize;
  /** 允许基于书签事实主动提示（关闭后仅点击时显示状态） */
  chatter: boolean;
  /** 眼珠跟随指针（关闭可减少指针事件响应） */
  follow: boolean;
}

export const PET_DEFAULT_SETTINGS: PetSettings = {
  enabled: true,
  size: 56,
  chatter: true,
  follow: true,
};

export const PET_SIZES: PetSize[] = [48, 56, 72];

const EMPTY_CHATTER: ChatterState = { lastAnyAt: 0, lastById: {}, mutedUntil: 0 };

interface PetStore extends PetSettings {
  chatterState: ChatterState;
  lastSuccessAt: number;
  lastFailureAt: number;
  lastActiveAt: number;
  loaded: boolean;

  load: () => Promise<void>;
  update: (patch: Partial<PetSettings>) => Promise<void>;
  touch: (now?: number) => void;
  markSuccess: (now?: number) => void;
  markFailure: (now?: number) => void;
  spoken: (factId: string, now?: number) => void;
  muteUntil: (until: number) => void;
}

/** 仅提取合法设置字段，旧版本遗留的 design 等字段自动忽略 */
export function pickPetSettings(raw: unknown): Partial<PetSettings> {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: Partial<PetSettings> = {};
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
  if (typeof src.chatter === 'boolean') out.chatter = src.chatter;
  if (typeof src.follow === 'boolean') out.follow = src.follow;
  if (src.size === 48 || src.size === 56 || src.size === 72) out.size = src.size;
  return out;
}

export const usePetStore = create<PetStore>((set, get) => ({
  ...PET_DEFAULT_SETTINGS,
  chatterState: EMPTY_CHATTER,
  lastSuccessAt: 0,
  lastFailureAt: 0,
  lastActiveAt: 0,
  loaded: false,

  load: async () => {
    try {
      const data = await chrome.storage.local.get([PET_STORAGE_KEY, PET_CHATTER_KEY]);
      const settings = pickPetSettings(data[PET_STORAGE_KEY]);
      const rawChatter = data[PET_CHATTER_KEY] as Partial<ChatterState> | undefined;
      set({
        ...settings,
        chatterState: rawChatter
          ? {
              lastAnyAt: Number(rawChatter.lastAnyAt) || 0,
              lastById: rawChatter.lastById && typeof rawChatter.lastById === 'object' ? rawChatter.lastById : {},
              mutedUntil: Number(rawChatter.mutedUntil) || 0,
            }
          : EMPTY_CHATTER,
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },

  update: async (patch) => {
    const clean = pickPetSettings(patch);
    set(clean);
    const current: PetSettings = {
      enabled: get().enabled,
      size: get().size,
      chatter: get().chatter,
      follow: get().follow,
    };
    try {
      await chrome.storage.local.set({ [PET_STORAGE_KEY]: current });
    } catch {
      // 落盘失败不影响本次会话状态
    }
  },

  touch: (now = Date.now()) => set({ lastActiveAt: now }),
  markSuccess: (now = Date.now()) => set({ lastSuccessAt: now }),
  markFailure: (now = Date.now()) => set({ lastFailureAt: now }),

  spoken: (factId, now = Date.now()) => {
    const prev = get().chatterState;
    const next: ChatterState = {
      lastAnyAt: now,
      lastById: { ...prev.lastById, [factId]: now },
      mutedUntil: prev.mutedUntil,
    };
    set({ chatterState: next });
    void chrome.storage.local.set({ [PET_CHATTER_KEY]: next }).catch(() => {});
  },

  muteUntil: (until) => {
    const prev = get().chatterState;
    if (until <= prev.mutedUntil) return;
    set({ chatterState: { ...prev, mutedUntil: until } });
  },
}));
