/**
 * ── 设置页外壳：悬浮玻璃工作台 ──
 *
 * 结构分三层，从后到前：
 *   ① 舞台（.mk-stage）：光斑 + 网格。玻璃必须有东西可折射，否则只是块灰板；
 *   ② 玻璃外壳（.mk-pane）：悬浮在舞台上的圆角工作台，四周留出舞台边缘；
 *   ③ 玻璃侧栏 + 独立滚动内容区：导航不动，内容自己滚。
 *
 * 为什么不做「全屏铺满」：扩展页无法模糊背后的网页，铺满时玻璃只会糊到自己的纯色底，
 * 看起来像脏。留出舞台边缘后，侧栏与卡片都能透出底下的光斑与网格，玻璃才有厚度。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Check,
  Database,
  Monitor,
  Moon,
  Palette,
  Plug,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
  Zap,
  Keyboard,
  Cat,
} from 'lucide-react';
import { BrandMark } from '@/components/theme/theme-provider';
import { useConfigStore } from '@/stores/configStore';
import { useThemeStore, type Theme } from '@/stores/themeStore';
import { appVersion } from '@/lib/version';
import { openUrl } from '@/lib/open-url';
import { cn } from '@/lib/utils';
import { UpdateCheckDialog, useUpdateAvailable } from '@/components/update/update-check-dialog';
import { SettingsSearchProvider } from './settings-search';

export interface SettingsSectionMeta {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  group: 'connection' | 'agent' | 'personal';
}

/**
 * 分区清单：导航、搜索计数、滚动高亮都以这一份为唯一来源。
 *
 * **顺序必须与 config-form 的渲染顺序一致**。曾经这里把「外观/宠物」排在
 * 「点子/对外接口」前面，导航点「外观」会跳到页面更靠下的位置，
 * 视觉上像往回翻——导航顺序就是阅读顺序，别让两者分叉。
 */
export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  { id: 'health', label: '健康检查', icon: ShieldCheck, group: 'connection' },
  { id: 'ai', label: 'AI 服务', icon: Plug, group: 'connection' },
  { id: 'search', label: '搜索', icon: Search, group: 'connection' },
  { id: 'context', label: '上下文与预算', icon: SlidersHorizontal, group: 'connection' },
  { id: 'agent', label: 'Agent 行为', icon: Zap, group: 'agent' },
  { id: 'memory', label: '长期记忆', icon: Brain, group: 'agent' },
  { id: 'personalize', label: '个性化', icon: Sparkles, group: 'agent' },
  { id: 'ideas', label: '点子', icon: Sparkles, group: 'agent' },
  { id: 'external', label: '对外接口', icon: Plug, group: 'agent' },
  { id: 'appearance', label: '外观', icon: Palette, group: 'personal' },
  { id: 'pet', label: '宠物', icon: Cat, group: 'personal' },
  { id: 'data', label: '数据管理', icon: Database, group: 'personal' },
];

const GROUPS: Array<{ id: SettingsSectionMeta['group']; label: string }> = [
  { id: 'connection', label: '模型与连接' },
  { id: 'agent', label: 'Agent' },
  { id: 'personal', label: '外观与数据' },
];

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);

export function SettingsShell({ children }: { children: React.ReactNode }) {
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string>(SETTINGS_SECTIONS[0]!.id);
  const [updateOpen, setUpdateOpen] = useState(false);
  const updateAvailable = useUpdateAvailable();
  /** 分区可见性（各 Section 渲染后上报；搜索时驱动导航淡化与空状态） */
  const [visibleSections, setVisibleSections] = useState<Record<string, boolean>>({});
  const [matchCount, setMatchCount] = useState(0);
  /** 滚动边缘：只在真的滚动了才出现，静态页面不该有一条发亮的带子 */
  const [edgeState, setEdgeState] = useState({ top: false, bottom: false });
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pendingJump = useRef<string | null>(null);
  /**
   * 平滑滚动期间的高亮锁。
   *
   * 点导航是 `behavior: 'smooth'`，浏览器会滚过中间所有分区；
   * 滚动监听在途中每帧都算一次，于是高亮会依次闪过「Agent → 记忆 → …」，
   * 用户看到的是"我点的是外观，选中的却是别的"。
   *
   * 锁的释放**按位置**判断，不按时间：只要还没到达目标 scrollTop，就不接管高亮。
   * 用时间判断会两头不讨好——短距离拖太久，长距离又提前解锁。
   */
  const jumpLock = useRef<{ id: string; target: number } | null>(null);
  /** 高亮计算函数：跳转落定与深链接重试都要主动触发一次 */
  const computeRef = useRef<(() => void) | null>(null);
  const saveError = useConfigStore((s) => s.saveError);

  const activeMeta = useMemo(
    () => SETTINGS_SECTIONS.find((s) => s.id === activeId) ?? SETTINGS_SECTIONS[0]!,
    [activeId],
  );

  const reportSection = (id: string, visible: boolean) => {
    setVisibleSections((prev) => (prev[id] === visible ? prev : { ...prev, [id]: visible }));
  };

  /* ── 滚动高亮：以滚动容器上沿为基准，取"最后一个越过上沿的分区" ── */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame = 0;
    const compute = () => {
      frame = 0;
      /*
       * 平滑跳转途中不接管高亮：目标由 scrollToSection 指定。
       * 只有真的滚到目标位置（±2px）才解锁——最后一个分区到不了顶部，
       * 目标会被截到最大滚动高度，所以"已在底部"同样算到达。
       */
      const lock = jumpLock.current;
      if (lock) {
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        if (!atBottom && Math.abs(el.scrollTop - lock.target) > 2) return;
        jumpLock.current = null;
      }
      setEdgeState((prev) => {
        const atTop = el.scrollTop > 6;
        const atBottom = el.scrollTop + el.clientHeight < el.scrollHeight - 6;
        return prev.top === atTop && prev.bottom === atBottom
          ? prev
          : { top: atTop, bottom: atBottom };
      });
      // 页头现在是独立的一块玻璃，不压在内容上，上沿留 24px 就够；
      // 之前用 96 是按"页头盖住内容"算的，高亮会滞后一整个分区。
      const top = el.getBoundingClientRect().top + 24;
      let current = '';
      /*
       * 必须按**文档顺序**遍历，不能按导航清单的顺序。
       *
       * 导航把「外观」放在「宠物」前面，而配置表单里是先宠物、后外观；
       * 按清单顺序遍历时，外观虽然已经滚到上沿，但后面那个"宠物"节点
       * 位置更靠上（它的 top 更小），于是高亮被宠物抢走——
       * 用户点「外观」看到的是页头写着「宠物」，这是实测到的错。
       * 改成先按 DOM 位置排一次，再取最后一个越过上沿的。
       */
      const ordered = SETTINGS_SECTIONS.map((s) => ({
        id: s.id,
        node: document.getElementById(s.id),
      }))
        .filter((x): x is { id: string; node: HTMLElement } => !!x.node && !x.node.hidden)
        .sort((a, b) => a.node.getBoundingClientRect().top - b.node.getBoundingClientRect().top);
      for (const { id, node } of ordered) {
        if (node.getBoundingClientRect().top <= top) current = id;
        else if (!current) current = id;
      }
      if (current) setActiveId(current);
    };
    computeRef.current = compute;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(compute);
    };
    compute();
    el.addEventListener('scroll', onScroll, { passive: true });
    /*
     * scrollend：平滑滚动真正落定的那一刻。部分 Chromium 版本还没有这个事件，
     * 所以再挂一个 260ms 的兜底——两者都会走同一个 compute，重复调用是幂等的。
     */
    const settle = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(compute);
    };
    el.addEventListener('scrollend', settle);
    let settleTimer = 0;
    const onScrollDebounced = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(settle, 260);
    };
    el.addEventListener('scroll', onScrollDebounced, { passive: true });
    /*
     * 用户自己动手时立刻放弃跳转锁：否则高亮会卡在目标项上，
     * 跟实际看到的分区脱节。锁只挡高亮，从不挡滚动。
     */
    const releaseLock = () => {
      jumpLock.current = null;
    };
    el.addEventListener('wheel', releaseLock, { passive: true });
    el.addEventListener('touchstart', releaseLock, { passive: true });
    el.addEventListener('keydown', releaseLock);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      computeRef.current = null;
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('scrollend', settle);
      el.removeEventListener('scroll', onScrollDebounced);
      el.removeEventListener('wheel', releaseLock);
      el.removeEventListener('touchstart', releaseLock);
      el.removeEventListener('keydown', releaseLock);
      window.clearTimeout(settleTimer);
    };
  }, []);

  /* ── 查询变化后，高亮回到第一个可见分区；一个都不剩时清空高亮（别让隐藏项还挂着选中底） ── */
  useEffect(() => {
    if (!query) return;
    const first = SETTINGS_SECTIONS.find((s) => visibleSections[s.id]);
    setActiveId(first ? first.id : '');
  }, [query, visibleSections]);

  /* ── 搜索命中行数（未命中的行由 SettingRow 直接不渲染，所以数到的就是命中项） ── */
  useEffect(() => {
    const t = setTimeout(() => {
      setMatchCount(document.querySelectorAll('[data-setting-row]').length);
    }, 0);
    return () => clearTimeout(t);
  }, [query, visibleSections]);

  /* ── ⌘K / `/` 聚焦搜索，Esc 清空 ── */
  useEffect(() => {
    const isEditable = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      if (!el) return false;
      return (
        el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        el.tagName === 'SELECT' ||
        el.isContentEditable
      );
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.key === '/' && !isEditable(e.target)) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) {
        setQuery('');
        searchRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /*
   * 分区跳转**只滚内容容器**，不用 `scrollIntoView`。
   *
   * scrollIntoView 会连带滚动所有祖先：body 被推上去一屏，舞台外的纯色底就露在
   * 视口底部，看上去像页面被裁掉一块。自己算 offsetTop 只动 .mk-pane-scroll。
   */
  const scrollToSection = (id: string, smooth = false) => {
    const box = scrollRef.current;
    const el = document.getElementById(id);
    if (!box || !el) return;
    // offsetTop 的参照是最近的定位祖先（.mk-stage），不是滚动容器；
    // 直接换算成容器内偏移，深链接才不会停在上一个分区。
    const raw =
      el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12;
    // 最后一个分区到不了容器顶部：目标要截到最大可滚动位置，否则锁永远等不到 ±2px。
    const top = Math.min(raw, Math.max(0, box.scrollHeight - box.clientHeight));
    /*
     * 锁住目标高亮：平滑滚动要经过一串分区，途中高亮会被中间项抢走。
     * 锁按位置释放（见 compute），另有手动滚动与 1.4s 超时两道兜底。
     */
    const lock = { id, target: top };
    jumpLock.current = lock;
    setActiveId(id);
    box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    /*
     * 超时后主动重算一次：如果终点恰好停在分区顶部，
     * 浏览器不会再发 scroll 事件，高亮就会一直停在锁期间的值上。
     */
    window.setTimeout(() => {
      if (jumpLock.current !== lock) return;
      jumpLock.current = null;
      computeRef.current?.();
    }, 1400);
  };

  /* ── 深链接（options.html#health）：分区在配置载入后才出现，所以要重试几次 ── */
  useEffect(() => {
    const target = window.location.hash.replace('#', '');
    if (!target) return;
    let tries = 0;
    let settle: number | undefined;
    const timer = setInterval(() => {
      const el = document.getElementById(target);
      if (el && !el.hidden) {
        /*
         * 一次不够：分区上面的卡片（外观预览、记忆列表）在配置读完后才长高，
         * 第一次算出的位置会偏上。连续几帧重新校准，位置才落得准。
         */
        let rounds = 0;
        settle = window.setInterval(() => {
          scrollToSection(target);
          setActiveId(target);
          if (++rounds >= 6) window.clearInterval(settle);
        }, 80);
        scrollToSection(target);
        setActiveId(target);
        window.clearInterval(timer);
      } else if (++tries > 30) {
        window.clearInterval(timer);
      }
    }, 100);
    return () => {
      window.clearInterval(timer);
      if (settle !== undefined) window.clearInterval(settle);
    };
  }, []);

  /*
   * 健康检查里的「去配置」：跳到「AI 服务」分区，并把焦点放到**第一个缺失字段**。
   *
   * 为什么不让 HealthPanel 自己 getElementById + focus：
   *  · API Key 输入框只在 provider 需要 Key 时渲染；缺的是 Base URL / 模型时它不存在；
   *  · 元素在视口外时，focus() 会把焦点放过去但页面滚动位置不稳；
   *  · 分区高度在配置载入后才稳定，必须等落位完成再聚焦。
   * 设置壳是唯一知道分区锚点与滚动容器的地方，所以统一在这里处理。
   */
  useEffect(() => {
    const onFocusConfig = () => {
      scrollToSection('ai', true);
      let tries = 0;
      const timer = window.setInterval(() => {
        const base = document.getElementById('base-url') as HTMLInputElement | null;
        const key = document.getElementById('api-key') as HTMLInputElement | null;
        const model = document.getElementById('model') as HTMLInputElement | null;
        const blank = (el: HTMLInputElement | null) => !el || !el.value.trim();
        const target = blank(base) ? base : blank(key) ? key : blank(model) ? model : key ?? base;
        if (target) {
          window.clearInterval(timer);
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          target.focus({ preventScroll: true });
          if (typeof target.select === 'function') target.select();
          return;
        }
        if (++tries > 40) window.clearInterval(timer);
      }, 100);
    };
    document.addEventListener('markai:focus-config-field', onFocusConfig);
    return () => document.removeEventListener('markai:focus-config-field', onFocusConfig);
  }, []);

  /** 跳转：搜索中先清空查询，等分区重新出现后再滚 */
  const jumpTo = (id: string) => {
    if (query) {
      pendingJump.current = id;
      setQuery('');
      return;
    }
    const el = document.getElementById(id);
    if (el && !el.hidden) {
      scrollToSection(id, true);
      setActiveId(id);
    }
  };

  useEffect(() => {
    if (query || !pendingJump.current) return;
    const id = pendingJump.current;
    pendingJump.current = null;
    requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (!el || el.hidden) return;
      scrollToSection(id, true);
      setActiveId(id);
    });
  }, [query]);

  const reported = Object.keys(visibleSections).length;
  const anyVisible = SETTINGS_SECTIONS.some((s) => visibleSections[s.id]);
  const noMatch = Boolean(query) && reported > 0 && !anyVisible;

  const isDimmed = (id: string) => Boolean(query) && visibleSections[id] === false;

  const compactNav = SETTINGS_SECTIONS.map((s) => {
    const Icon = s.icon;
    return (
      <a
        key={s.id}
        href={`#${s.id}`}
        onClick={(e) => {
          e.preventDefault();
          jumpTo(s.id);
        }}
        data-nav-id={s.id}
        data-active={String(s.id === activeId)}
        className={cn(
          'mk-press flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-2xs font-medium whitespace-nowrap transition-colors',
          s.id === activeId
            ? 'border-accent/30 bg-card/80 text-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.7),0_2px_8px_-6px_rgb(16_24_40/0.4)]'
            : 'border-border/60 bg-card/35 text-muted-foreground hover:text-foreground',
          isDimmed(s.id) && 'opacity-40',
        )}
      >
        <Icon className="h-3 w-3" />
        {s.label}
      </a>
    );
  });

  return (
    <SettingsSearchProvider
      query={query}
      visibleSections={visibleSections}
      reportSection={reportSection}
    >
      <div className="mk-stage flex h-full min-h-0 flex-col">
        {/*
         * 舞台分三块独立的玻璃：左侧栏 / 顶部页头 / 内容区。
         *
         * 旧版是一张巨大的外壳把侧栏和内容一起罩住——玻璃只有最外圈一条边，
         * 内部全被同一个 backdrop 糊成一片，看上去就是「一张白纸 + 分隔线」。
         * 拆成三块后每块都有自己的边缘、厚度和反光，悬浮感才成立；
         * 块与块之间的缝隙直接露出舞台，光斑与圆环从缝里穿过去。
         */}
        <div aria-hidden="true" className="mk-stage-ring hidden lg:block" />
        <div aria-hidden="true" className="mk-stage-ring mk-stage-ring-2 hidden lg:block" />
        <div aria-hidden="true" className="mk-stage-beam hidden lg:block" />
        <div aria-hidden="true" className="mk-stage-veil hidden lg:block" />

        <div className="flex min-h-0 flex-1 gap-0 lg:gap-4 lg:p-4">
          {/* ── 侧栏（桌面）：独立一块玻璃，和内容之间留缝 ── */}
          <aside className="mk-pane mk-pane-rail hidden h-full w-[236px] shrink-0 flex-col overflow-hidden rounded-[20px] lg:flex">
            <div className="flex items-center justify-between px-4 pt-5 pb-3.5">
              <div>
                <BrandMark />
                <p className="mt-1.5 pl-0.5 text-2xs text-muted-foreground">书签管家</p>
              </div>
              <button
                type="button"
                onClick={() => setUpdateOpen(true)}
                aria-label={updateAvailable ? '有新版本，打开检查更新' : '检查更新'}
                title={updateAvailable ? '有新版本' : '检查更新'}
                data-testid="settings-check-update"
                className="mk-press relative rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-card/70 hover:text-foreground"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {updateAvailable && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent shadow-[0_0_8px_var(--color-accent)]"
                  />
                )}
              </button>
            </div>

            <div className="px-3 pb-1">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索设置"
                  aria-label="搜索设置"
                  spellCheck={false}
                  className={cn(
                    'h-8 w-full rounded-[9px] border border-border/70 bg-card/35 pr-14 pl-8 text-xs text-foreground backdrop-blur-sm transition-colors',
                    'placeholder:text-muted-foreground/70',
                    'hover:border-input focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 focus-visible:outline-none',
                  )}
                />
                {query ? (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                    aria-label="清空搜索"
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-xs p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : (
                  <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-[5px] border border-border/60 bg-card/50 px-1.5 py-0.5 text-2xs text-muted-foreground">
                    {IS_MAC ? '⌘K' : 'Ctrl K'}
                  </span>
                )}
              </div>
            </div>

            <div className="mt-1.5 flex-1 overflow-y-auto px-2.5 pb-4">
              <nav aria-label="设置分类" className="space-y-4">
                {GROUPS.map((group) => (
                  <div key={group.id}>
                    <p className="mb-1.5 px-2.5 text-2xs font-medium tracking-[0.1em] text-muted-foreground/65">
                      {group.label}
                    </p>
                    <div className="space-y-[3px]">
                      {SETTINGS_SECTIONS.filter((s) => s.group === group.id).map((s) => {
                        const Icon = s.icon;
                        const on = s.id === activeId;
                        return (
                          <a
                            key={s.id}
                            href={`#${s.id}`}
                            onClick={(e) => {
                              e.preventDefault();
                              jumpTo(s.id);
                            }}
                            data-nav-id={s.id}
                            data-active={String(on)}
                            aria-current={on ? 'page' : undefined}
                            className={cn(
                              'mk-nav-item group flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-xs',
                              on
                                ? 'font-medium text-accent'
                                : 'text-muted-foreground hover:bg-card/50 hover:text-foreground',
                              isDimmed(s.id) && 'opacity-40',
                            )}
                          >
                            {/* 选中条：只动 transform，不触发布局 */}
                            <span
                              aria-hidden="true"
                              className={cn(
                                'absolute top-1/2 left-[2px] h-4 w-[2.5px] -translate-y-1/2 rounded-full bg-accent shadow-[0_0_8px_var(--color-accent)] transition-transform duration-200',
                                on ? 'scale-y-100' : 'scale-y-0',
                              )}
                            />
                            <Icon
                              className={cn(
                                'h-3.5 w-3.5 shrink-0 transition-colors',
                                on ? 'text-accent' : 'text-muted-foreground/85 group-hover:text-foreground',
                              )}
                            />
                            <span className="truncate">{s.label}</span>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </nav>
            </div>

            <div className="border-t border-border/35 px-3 py-3.5">
              <p className="mb-1.5 px-1 text-2xs font-medium tracking-[0.1em] text-muted-foreground/65">
                外观
              </p>
              <ThemeSegment />
              <div className="mt-3 flex items-center justify-between gap-2 px-1 text-2xs text-muted-foreground">
                <span>v{appVersion()}</span>
                <button
                  type="button"
                  onClick={() => void openUrl('chrome://extensions/shortcuts')}
                  className="flex items-center gap-1 text-accent transition-colors hover:underline"
                  title="在扩展快捷键页配置全局快捷键"
                >
                  <Keyboard className="h-3 w-3" />
                  快捷键
                </button>
              </div>
            </div>
          </aside>

          {/* ── 内容区 ── */}
          <div className="flex min-w-0 flex-1 flex-col gap-0 lg:gap-4">
            {/* 页头单独一块玻璃：和内容之间留缝，滚动时内容从它下面穿过 */}
            <header className="mk-pane mk-pane-head sticky top-0 z-20 shrink-0 rounded-none lg:static lg:rounded-[16px]">
              <div className="mx-auto flex w-full max-w-[860px] items-center justify-between gap-3 px-4 py-3 sm:px-7">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="lg:hidden">
                    <BrandMark />
                  </div>
                  <div className="hidden min-w-0 items-baseline gap-2.5 sm:flex">
                    <h1 className="truncate text-sm leading-5 font-semibold tracking-tight text-foreground">
                      {query ? `搜索「${query}」` : activeMeta.label}
                    </h1>
                    <span className="shrink-0 text-2xs text-muted-foreground/80">
                      {GROUPS.find((g) => g.id === activeMeta.group)?.label}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {query ? (
                    <span className="text-2xs text-muted-foreground">{matchCount} 项匹配</span>
                  ) : saveError ? (
                    <span className="flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
                      <ShieldAlert className="h-3 w-3" />
                      保存失败
                    </span>
                  ) : (
                    <span className="hidden items-center gap-1 text-2xs text-muted-foreground/75 sm:flex">
                      <Check className="h-3 w-3 text-success/80" />
                      已保存
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setUpdateOpen(true)}
                    aria-label={updateAvailable ? '有新版本，打开检查更新' : '检查更新'}
                    title={updateAvailable ? '有新版本' : '检查更新'}
                    className="relative rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground lg:hidden"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {updateAvailable && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent"
                      />
                    )}
                  </button>
                  <ThemeToggleCompact />
                </div>
              </div>
            </header>

            <div
              ref={scrollRef}
              className="mk-pane mk-pane-scroll min-h-0 flex-1 overflow-y-auto rounded-none lg:rounded-[20px]"
            >
              {edgeState.top && (
                <div aria-hidden="true" className="mk-scroll-edge mk-scroll-edge-top" />
              )}
              <div className="mx-auto w-full max-w-[860px] px-4 pt-5 pb-20 sm:px-7 sm:pt-7">
                {/* 小屏：品牌在顶栏、搜索与横向分区导航在这里（侧栏收起来，功能不跟着消失） */}
                <div className="mb-4 space-y-2 lg:hidden">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索设置"
                      aria-label="搜索设置（小屏）"
                      spellCheck={false}
                      className="h-9 w-full rounded-lg border border-border/70 bg-card/50 pr-9 pl-8 text-xs text-foreground backdrop-blur-sm focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 focus-visible:outline-none"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        aria-label="清空搜索"
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-xs p-1 text-muted-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <nav aria-label="设置分类（小屏）" className="flex gap-1.5 overflow-x-auto pb-1">
                    {compactNav}
                  </nav>
                </div>

                {noMatch ? (
                  <div className="mk-pane mk-pane-card flex flex-col items-center gap-2 rounded-xl px-6 py-14 text-center">
                    <Search className="h-5 w-5 text-muted-foreground/60" />
                    <p className="text-sm font-medium text-foreground">没有匹配「{query}」的设置</p>
                    <p className="max-w-xs text-2xs leading-4 text-muted-foreground">
                      试试更短的关键词，例如「思考」「模型」「记忆」「主题」；也可以直接清空搜索。
                    </p>
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      className="mt-1 text-2xs text-accent hover:underline"
                    >
                      清空搜索
                    </button>
                  </div>
                ) : (
                  children
                )}
              </div>
              {edgeState.bottom && (
                <div aria-hidden="true" className="mk-scroll-edge mk-scroll-edge-bottom" />
              )}
            </div>
          </div>
        </div>
      </div>
      <UpdateCheckDialog open={updateOpen} onOpenChange={setUpdateOpen} />
    </SettingsSearchProvider>
  );
}

/** 侧栏主题分段：浅色 / 深色 / 跟随系统 */
function ThemeSegment() {
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const options: Array<{ value: Theme; icon: React.ComponentType<{ className?: string }>; label: string }> = [
    { value: 'light', icon: Sun, label: '浅色' },
    { value: 'dark', icon: Moon, label: '深色' },
    { value: 'system', icon: Monitor, label: '跟随系统' },
  ];
  return (
    <div role="radiogroup" aria-label="外观主题" className="mk-seg grid grid-cols-3 gap-1 rounded-lg border border-border/60 p-1">
      {options.map((o) => {
        const selected = theme === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={o.label}
            title={o.label}
            onClick={() => void setTheme(o.value)}
            className={cn(
              'flex h-7 items-center justify-center gap-1 rounded-md text-2xs transition-all duration-200',
              selected
                ? 'bg-card font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <o.icon className="h-3 w-3" />
          </button>
        );
      })}
    </div>
  );
}

/** 顶栏的紧凑主题切换（小屏也在，避免"换主题只能靠侧栏"） */
function ThemeToggleCompact() {
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  return (
    <button
      type="button"
      onClick={() => void setTheme(dark ? 'light' : 'dark')}
      aria-label={dark ? '切换到浅色模式' : '切换到深色模式'}
      title={dark ? '切换到浅色模式' : '切换到深色模式'}
      className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {dark ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
    </button>
  );
}
