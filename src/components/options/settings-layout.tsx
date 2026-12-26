/**
 * ── 设置页外壳：左侧目录 + 右侧表单 ──
 *
 * 旧版是「舞台 + 多层玻璃 + 指针反光 + 顺次入场」的展示型外壳：
 * 一张卡片上叠着背景模糊、conic 厚边、噪点、跟随指针的高光，
 * 页面背后还有一条 84 秒循环位移的大面积渐变。实测（Chrome，1440×1000）
 * 滚动 120 帧时平均帧 28.8ms、18 帧超过 32ms、最长 411ms，
 * 单是关掉那条背景循环动画，长帧就全部消失（16.7ms / 0 帧超标）。
 *
 * 设置页不是展示页：用户来这里是为了改一项设置然后离开。
 * 所以这里回到最朴素的表单结构——目录、标题、行、控件，
 * 只用 1px 分隔线和留白分组，不再有任何装饰性动画与大面积模糊。
 * 保留的动效只有开关/单选的状态过渡（120ms 颜色变化），它不触发重绘风暴。
 */

import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  FolderInput,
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
 * **顺序必须与 config-form 的渲染顺序一致**——导航顺序就是阅读顺序，
 * 两边分叉时点导航会往回翻。
 */
export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  { id: 'health', label: '健康检查', icon: ShieldCheck, group: 'connection' },
  { id: 'ai', label: 'AI 服务', icon: Plug, group: 'connection' },
  { id: 'search', label: '搜索', icon: Search, group: 'connection' },
  { id: 'context', label: '上下文与预算', icon: SlidersHorizontal, group: 'connection' },
  { id: 'agent', label: 'Agent 行为', icon: Zap, group: 'agent' },
  { id: 'organize', label: '自动整理', icon: FolderInput, group: 'agent' },
  { id: 'memory', label: '长期记忆', icon: Brain, group: 'agent' },
  { id: 'personalize', label: '个性化', icon: Sparkles, group: 'agent' },
  { id: 'ideas', label: '点子', icon: Sparkles, group: 'agent' },
  { id: 'external', label: '对外接口', icon: Plug, group: 'agent' },
  { id: 'appearance', label: '外观', icon: Palette, group: 'personal' },
  { id: 'pet', label: '宠物', icon: Cat, group: 'personal' },
  { id: 'data', label: '数据管理', icon: Database, group: 'personal' },
  { id: 'security', label: '安全机制', icon: ShieldCheck, group: 'personal' },
];

const GROUPS: Array<{ id: SettingsSectionMeta['group']; label: string }> = [
  { id: 'connection', label: '模型与连接' },
  { id: 'agent', label: 'Agent' },
  { id: 'personal', label: '外观与数据' },
];

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);

export function SettingsShell({ children }: { children: React.ReactNode }) {
  const [query, setQuery] = useState('');
  /**
   * 过滤用的查询串，比输入框晚一帧。
   *
   * 搜索要逐行调用 match() 并把未命中的行卸载；4× 降速下实测单键同步耗时约 9ms，
   * 打字时输入框会"黏手"。useDeferredValue 让输入框先更新（本地 state 立即回显），
   * 过滤在浏览器空闲时再跑；结果一致，只是晚一次渲染。
   */
  const deferredQuery = useDeferredValue(query);
  const [activeId, setActiveId] = useState<string>(SETTINGS_SECTIONS[0]!.id);
  const [updateOpen, setUpdateOpen] = useState(false);
  const updateAvailable = useUpdateAvailable();
  /** 分区可见性（各 Section 渲染后上报；搜索时驱动导航淡化与空状态） */
  const [visibleSections, setVisibleSections] = useState<Record<string, boolean>>({});
  const [matchCount, setMatchCount] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** 窄屏的搜索框（桌面搜索框 display:none，focus 会落到不可见元素上） */
  const mobileSearchRef = useRef<HTMLInputElement>(null);
  const pendingJump = useRef<string | null>(null);
  const saveError = useConfigStore((s) => s.saveError);

  const activeMeta = useMemo(
    () => SETTINGS_SECTIONS.find((s) => s.id === activeId) ?? SETTINGS_SECTIONS[0]!,
    [activeId],
  );

  const reportSection = (id: string, visible: boolean) => {
    setVisibleSections((prev) => (prev[id] === visible ? prev : { ...prev, [id]: visible }));
  };

  /* ── 滚动高亮：取"最后一个越过内容区上沿的分区" ──
   *
   * 只挂一个 passive 滚动监听，用 rAF 合并到每帧一次。
   * 旧版为了平滑跳转还要维护一套"高亮锁"，这里跳转是瞬时的，
   * 中间不会闪过别的分区，那套状态机整个删掉。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame = 0;
    const compute = () => {
      frame = 0;
      const top = el.getBoundingClientRect().top + 16;
      let current = '';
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
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(compute);
    };
    compute();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener('scroll', onScroll);
    };
  }, []);

  /* ── 查询变化后，高亮回到第一个可见分区；一个都不剩时清空 ── */
  useEffect(() => {
    if (!deferredQuery) return;
    const first = SETTINGS_SECTIONS.find((s) => visibleSections[s.id]);
    setActiveId(first ? first.id : '');
  }, [deferredQuery, visibleSections]);

  /* ── 搜索命中行数（未命中的行由 SettingRow 直接不渲染） ── */
  useEffect(() => {
    const t = setTimeout(() => {
      const rows = document.querySelectorAll('[data-setting-row]').length;
      // 有的分区没有 data-setting-row（安全机制的 3 条说明）——按仍可见的分区数兜底，
      // 否则搜到它时页眉会写「0 项匹配」而正文却有内容。
      setMatchCount(rows || document.querySelectorAll('section[data-settings-section]:not([hidden])').length);
    }, 0);
    return () => clearTimeout(t);
  }, [deferredQuery, visibleSections]);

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
      const visibleSearch = () =>
        searchRef.current && searchRef.current.offsetParent !== null
          ? searchRef.current
          : mobileSearchRef.current ?? searchRef.current;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const input = visibleSearch();
        input?.focus();
        input?.select();
        return;
      }
      if (e.key === '/' && !isEditable(e.target)) {
        e.preventDefault();
        visibleSearch()?.focus();
        return;
      }
      if (
        e.key === 'Escape' &&
        (document.activeElement === searchRef.current || document.activeElement === mobileSearchRef.current)
      ) {
        setQuery('');
        (document.activeElement as HTMLElement | null)?.blur();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ── 跳转只滚内容容器，且是瞬时的 ──
   * 不用 scrollIntoView：它会连带滚动所有祖先；瞬时跳转也不会让高亮
   * 沿途闪过中间分区，省掉一整套锁。 */
  const scrollToSection = (id: string) => {
    const box = scrollRef.current;
    const el = document.getElementById(id);
    if (!box || !el) return;
    const raw = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12;
    const top = Math.min(raw, Math.max(0, box.scrollHeight - box.clientHeight));
    box.scrollTo({ top, behavior: 'auto' });
    setActiveId(id);
  };

  /* ── 深链接（options.html#health）：分区在配置载入后才出现，所以要重试几次 ── */
  useEffect(() => {
    const target = window.location.hash.replace('#', '');
    if (!target) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      const el = document.getElementById(target);
      if (el && !el.hidden) {
        scrollToSection(target);
        // 分区高度在配置读完后才稳定，再校准两次就够
        window.setTimeout(() => scrollToSection(target), 120);
        window.setTimeout(() => scrollToSection(target), 360);
        window.clearInterval(timer);
      } else if (++tries > 30) {
        window.clearInterval(timer);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, []);

  /* ── 健康检查里的「去配置」：跳到 AI 服务并聚焦第一个缺失字段 ── */
  useEffect(() => {
    const onFocusConfig = () => {
      scrollToSection('ai');
      let tries = 0;
      const timer = window.setInterval(() => {
        const base = document.getElementById('base-url') as HTMLInputElement | null;
        const key = document.getElementById('api-key') as HTMLInputElement | null;
        const model = document.getElementById('model') as HTMLInputElement | null;
        const blank = (el: HTMLInputElement | null) => !el || !el.value.trim();
        const target = blank(base) ? base : blank(key) ? key : blank(model) ? model : key ?? base;
        if (target) {
          window.clearInterval(timer);
          target.scrollIntoView({ block: 'center' });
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
    if (el && !el.hidden) scrollToSection(id);
  };

  useEffect(() => {
    if (deferredQuery || !pendingJump.current) return;
    const id = pendingJump.current;
    pendingJump.current = null;
    requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (!el || el.hidden) return;
      scrollToSection(id);
    });
  }, [deferredQuery]);

  const reported = Object.keys(visibleSections).length;
  const anyVisible = Object.values(visibleSections).some(Boolean);
  const noMatch = Boolean(deferredQuery) && reported > 0 && !anyVisible;
  const isDimmed = (id: string) => Boolean(deferredQuery) && visibleSections[id] === false;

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
          'flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap',
          s.id === activeId
            ? 'border-accent/30 bg-accent-muted font-medium text-accent'
            : 'border-border text-muted-foreground',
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
      query={deferredQuery}
      visibleSections={visibleSections}
      reportSection={reportSection}
    >
      <div className="mk-settings flex h-full min-h-0">
        {/* ── 目录（桌面） ── */}
        <aside className="mk-settings-nav hidden h-full w-[224px] shrink-0 flex-col border-r border-border bg-card lg:flex">
          <div className="mk-topbar justify-between px-4">
            <BrandMark />
            <button
              type="button"
              onClick={() => setUpdateOpen(true)}
              aria-label={updateAvailable ? '有新版本，打开检查更新' : '检查更新'}
              title={updateAvailable ? '有新版本' : '检查更新'}
              data-testid="settings-check-update"
              className="relative rounded-sm p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {updateAvailable && (
                <span aria-hidden="true" className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent" />
              )}
            </button>
          </div>

          <div className="px-3 pt-3 pb-2">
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
                  'h-8 w-full rounded-md border border-input bg-background pr-14 pl-8 text-xs text-foreground',
                  'placeholder:text-muted-foreground/70',
                  'focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 focus-visible:outline-none',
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
                <kbd className="mk-kbd pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
                  {IS_MAC ? '⌘K' : 'Ctrl K'}
                </kbd>
              )}
            </div>
          </div>

          <nav aria-label="设置分类" className="flex-1 overflow-y-auto px-2 pb-4">
            {GROUPS.map((group) => (
              <div key={group.id} className="mt-3 first:mt-1">
                <p className="mk-section-eyebrow mb-1 px-2">
                  {group.label}
                </p>
                <div className="space-y-px">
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
                          'flex h-8 items-center gap-2 rounded-md px-2 text-xs',
                          on
                            ? 'bg-accent-muted font-medium text-accent'
                            : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                          isDimmed(s.id) && 'opacity-40',
                        )}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{s.label}</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          <div className="border-t border-border px-3 py-3">
            <p className="mk-section-eyebrow mb-1.5 px-1">
              主题
            </p>
            <ThemeSegment />
            <div className="mt-3 flex items-center justify-between gap-2 px-1 text-2xs text-muted-foreground">
              <span>v{appVersion()}</span>
              <button
                type="button"
                onClick={() => void openUrl('chrome://extensions/shortcuts')}
                className="flex items-center gap-1 text-accent hover:underline"
                title="在扩展快捷键页配置全局快捷键"
              >
                <Keyboard className="h-3 w-3" />
                快捷键
              </button>
            </div>
          </div>
        </aside>

        {/* ── 内容区 ── */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="mk-topbar">
            <div className="mx-auto flex w-full max-w-[820px] items-center justify-between gap-3 px-4 sm:px-7">
              <div className="flex min-w-0 items-center gap-3">
                <div className="lg:hidden">
                  <BrandMark />
                </div>
                <div className="hidden min-w-0 items-baseline gap-2.5 sm:flex">
                  <h1 className="truncate text-sm leading-5 font-semibold tracking-tight text-foreground">
                    {deferredQuery ? `搜索「${deferredQuery}」` : activeMeta.label}
                  </h1>
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {GROUPS.find((g) => g.id === activeMeta.group)?.label}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {deferredQuery ? (
                  <span className="text-2xs text-muted-foreground">{matchCount} 项匹配</span>
                ) : saveError ? (
                  <span className="flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
                    <ShieldAlert className="h-3 w-3" />
                    保存失败
                  </span>
                ) : (
                  <span className="hidden items-center gap-1 text-2xs text-muted-foreground sm:flex">
                    <Check className="h-3 w-3 text-success" />
                    已保存
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setUpdateOpen(true)}
                  aria-label={updateAvailable ? '有新版本，打开检查更新' : '检查更新'}
                  title={updateAvailable ? '有新版本' : '检查更新'}
                  className="relative rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground lg:hidden"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {updateAvailable && (
                    <span aria-hidden="true" className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent" />
                  )}
                </button>
                <ThemeToggleCompact />
              </div>
            </div>
          </header>

          <div ref={scrollRef} className="mk-settings-scroll min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[820px] px-4 pt-5 pb-16 sm:px-7 sm:pt-6">
              {/* 小屏：品牌在顶栏，搜索与横向分区导航在这里 */}
              <div className="mb-4 space-y-2 lg:hidden">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    ref={mobileSearchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索设置"
                    aria-label="搜索设置（小屏）"
                    spellCheck={false}
                    className="h-9 w-full rounded-md border border-input bg-background pr-9 pl-8 text-xs text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 focus-visible:outline-none"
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

              {noMatch && (
                <div className="flex flex-col items-center gap-2 rounded-lg border border-border px-6 py-14 text-center">
                  <Search className="h-5 w-5 text-muted-foreground/60" />
                  <p className="text-sm font-medium text-foreground">没有匹配「{deferredQuery}」的设置</p>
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
              )}
              {/* 子区始终挂载：空态下卸载整个 children 会让 reportSection 收不到新查询的可见性，
                  换一个查询词后永远停在「没有匹配」——搜索一次搜不到就再也搜不了。 */}
              {children}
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
    <div role="radiogroup" aria-label="外观主题" className="grid grid-cols-3 gap-1 rounded-md border border-border p-1">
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
              'flex h-7 items-center justify-center gap-1 rounded-sm text-2xs',
              selected
                ? 'bg-accent-muted font-medium text-accent'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground',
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
      className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      {dark ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
    </button>
  );
}
