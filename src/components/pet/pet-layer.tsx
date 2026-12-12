/**
 * ── 宠物层：采集真实应用信号 → 驱动表情与气泡 ──
 *
 *  · 所有 store 通知合并到单个微任务，避免流式输出时高频重算；
 *  · 仅在状态变化时更新组件；
 *  · 点击直接显示当前状态说明，不做双击延迟。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAIStore } from '@/stores/aiStore';
import { useBookmarkStore } from '@/stores/bookmarkStore';
import { useUIStore } from '@/stores/uiStore';
import { useToastStore } from '@/lib/toast';
import { usePetStore } from '@/stores/petStore';
import { PetAvatar } from '@/components/pet/pet-avatar';
import { PetDirector, expressionOf, type PetState, type PetSignals } from '@/lib/pet/mood';
import { DEFAULT_CHATTER_CONFIG, pickChatter } from '@/lib/pet/chatter';
import { flattenForFacts, petFacts } from '@/lib/pet/facts';
import { pickPokeLine } from '@/lib/pet/lines';
import { cn } from '@/lib/utils';

const BUBBLE_TTL_MS = 5_500;
const CHATTER_TICK_MS = 20_000;
const FIRST_SPEAK_DELAY_MS = 6_000;
const DIRECTOR_TICK_MS = 4_000;
const ACTIVITY_THROTTLE_MS = 5_000;

function inputFocused(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export interface PetLayerProps {
  className?: string;
}

export function PetLayer({ className }: PetLayerProps) {
  const enabled = usePetStore((s) => s.enabled);
  const size = usePetStore((s) => s.size);
  const follow = usePetStore((s) => s.follow);
  const chatterEnabled = usePetStore((s) => s.chatter);
  const design = usePetStore((s) => s.design);

  const [state, setState] = useState<PetState>('idle');
  const [bubble, setBubble] = useState<{ key: string; text: string } | null>(null);

  const director = useRef<PetDirector | null>(null);
  const hideTimer = useRef<number | null>(null);
  const pokeSeed = useRef(0);

  if (director.current === null) director.current = new PetDirector();

  useEffect(() => {
    void usePetStore.getState().load();
  }, []);

  const showBubble = useCallback((text: string) => {
    setBubble({ key: `${Date.now()}`, text });
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      setBubble(null);
    }, BUBBLE_TTL_MS);
  }, []);

  useEffect(
    () => () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    },
    [],
  );

  // 合并 store 订阅 + 闲置心跳
  useEffect(() => {
    let queued = false;
    const decide = () => {
      const now = Date.now();
      const ai = useAIStore.getState();
      const bookmarks = useBookmarkStore.getState();
      const ui = useUIStore.getState();
      const pet = usePetStore.getState();
      const lastAssistant = [...ai.messages].reverse().find((m) => m.role === 'assistant');
      const signals: PetSignals = {
        phase: ai.activity?.phase ?? null,
        pendingDeletions: ai.pendingDeletions.filter((p) => p.status === 'pending').length,
        awaitingUser:
          Boolean(ui.confirmRequest) ||
          ui.dialog?.kind === 'delete' ||
          ui.dialog?.kind === 'delete-many',
        loadError: Boolean(bookmarks.loadError),
        chatError: Boolean(lastAssistant?.failed) && !ai.streaming,
        focused: inputFocused(),
        lastSuccessAt: pet.lastSuccessAt,
        lastFailureAt: pet.lastFailureAt,
        lastActiveAt: pet.lastActiveAt || now,
      };
      const next = director.current!.update(signals, now);
      setState((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        decide();
      });
    };

    decide();
    const unsubs = [
      useAIStore.subscribe(schedule),
      useBookmarkStore.subscribe(schedule),
      useUIStore.subscribe(schedule),
      usePetStore.subscribe(schedule),
    ];
    const heartbeat = window.setInterval(schedule, DIRECTOR_TICK_MS);
    return () => {
      for (const unsub of unsubs) unsub();
      window.clearInterval(heartbeat);
    };
  }, []);

  // 用户活动时间戳（节流）
  useEffect(() => {
    let lastWrite = 0;
    const note = () => {
      const now = Date.now();
      if (now - lastWrite < ACTIVITY_THROTTLE_MS) return;
      lastWrite = now;
      usePetStore.getState().touch(now);
    };
    window.addEventListener('pointermove', note, { passive: true });
    window.addEventListener('keydown', note, { passive: true });
    note();
    return () => {
      window.removeEventListener('pointermove', note);
      window.removeEventListener('keydown', note);
    };
  }, []);

  // Toast 反馈驱动成功/报错表情
  useEffect(() => {
    let seen: string | undefined;
    return useToastStore.subscribe((s) => {
      const top = s.toasts[s.toasts.length - 1];
      if (!top || top.id === seen) return;
      seen = top.id;
      if (top.variant === 'success') usePetStore.getState().markSuccess();
      else if (top.variant === 'destructive') usePetStore.getState().markFailure();
    });
  }, []);

  // 基于真实书签事实的主动提示（带冷却）
  useEffect(() => {
    if (!enabled || !chatterEnabled) return;
    let stopped = false;
    const tick = () => {
      if (stopped || document.visibilityState !== 'visible') return;
      const now = Date.now();
      const ai = useAIStore.getState();
      const ui = useUIStore.getState();
      const pet = usePetStore.getState();
      if (ai.streaming || ui.confirmRequest || ui.dialog) return;
      if (now < pet.chatterState.mutedUntil) return;
      const roots = useBookmarkStore.getState().roots;
      if (!roots.length) return;
      const facts = petFacts(flattenForFacts(roots));
      const picked = pickChatter(facts, pet.chatterState, now, DEFAULT_CHATTER_CONFIG);
      if (!picked) return;
      pet.spoken(picked.id, now);
      showBubble(picked.text);
    };
    const timer = window.setInterval(tick, CHATTER_TICK_MS);
    const first = window.setTimeout(tick, FIRST_SPEAK_DELAY_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearTimeout(first);
    };
  }, [enabled, chatterEnabled, showBubble]);

  const handleClick = useCallback(() => {
    usePetStore.getState().touch();
    showBubble(pickPokeLine(state, pokeSeed.current++));
  }, [state, showBubble]);

  if (!enabled) return null;

  const expr = expressionOf(state);

  return (
    <div className={cn('pet-shell pointer-events-none absolute z-10 select-none', className)} data-testid="pet">
      {bubble && (
        <div
          key={bubble.key}
          className="pet-bubble markai-glass markai-glass-liquid pointer-events-none absolute bottom-full left-0 mb-2 w-max max-w-[200px] rounded-lg px-2.5 py-1.5 text-2xs leading-4 text-foreground shadow-lg"
          role="status"
          aria-live="polite"
          data-testid="pet-bubble"
        >
          <span className="pet-bubble-caret" aria-hidden="true" />
          {bubble.text}
        </div>
      )}
      <button
        type="button"
        onClick={handleClick}
        className="pointer-events-auto block cursor-pointer rounded-full p-0 transition-transform duration-150 active:scale-95 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        aria-label={`${design.name}：${expr.aria}`}
        title={`${design.name}：${expr.aria}`}
        data-pet-state={state}
      >
        <PetAvatar state={state} size={size} follow={follow} decorative design={design} />
      </button>
    </div>
  );
}
