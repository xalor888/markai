/**
 * ── 设置页的两种基本块：分组 与 设置行 ──
 *
 * 结构只有两层：
 *  - `SettingsSection`：一个分组标题（可带一句说明）+ 若干行；
 *  - `SettingRow`：标签与说明在左、控件右对齐；`ToggleRow` 是整行可点的开关。
 *
 * 视觉上只用 1px 分隔线和留白。旧版的玻璃卡片、图标玻璃块、内凹行区、
 * 入场动画全部去掉——它们让每一节都要单独合成一层模糊，
 * 而设置页的内容密度根本不需要靠这些来分组。
 */

import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { SectionMatchContext, useSectionMatched, useSettingsSearch } from './settings-search';

export interface SettingsSectionProps {
  /** 锚点 id：左侧导航与 `options.html#ai` 这类链接都靠它 */
  id: string;
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  /** 一句话说明这一节在管什么（不是重复标题） */
  description?: string;
  /** 搜索别名：中文叫法 + 英文/术语（`api key base url`） */
  keywords?: string;
  badge?: ReactNode;
  /** 分组底部操作条（例如「测试连接」） */
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function SettingsSection({
  id,
  icon: Icon,
  title,
  description,
  keywords,
  badge,
  footer,
  children,
  className,
}: SettingsSectionProps) {
  const { query, match, reportSection } = useSettingsSearch();
  const sectionHit = !query || match(title, description, keywords);
  const ref = useRef<HTMLElement>(null);
  const [childHit, setChildHit] = useState(false);

  /*
   * 分区是否还有"命中但未渲染的行"。
   *
   * 只数 DOM 里剩下的 `[data-setting-row]`：未命中的行由 SettingRow 返回 null，
   * 所以"还有行"就等于"还有命中项"。layout effect 在绘制前完成，
   * 因此输入搜索词时不会先闪一下空分组。
   */
  useLayoutEffect(() => {
    if (!query || sectionHit) {
      setChildHit(true);
      return;
    }
    setChildHit(Boolean(ref.current?.querySelector('[data-setting-row]')));
  }, [query, sectionHit]);

  const hidden = Boolean(query) && !sectionHit && !childHit;

  useLayoutEffect(() => {
    reportSection(id, !hidden);
  }, [id, hidden, reportSection]);

  return (
    <SectionMatchContext.Provider value={!query || sectionHit}>
      <section
        ref={ref as RefObject<HTMLElement>}
        id={id}
        hidden={hidden}
        data-settings-section={id}
        className={cn('scroll-mt-20 border-b border-border pb-2 last:border-b-0', className)}
      >
        <header className="flex items-center gap-2.5 px-1 pt-5 pb-2.5">
          {Icon && <Icon className="h-4 w-4 shrink-0 text-accent" />}
          <div className="min-w-0 flex-1">
            <h2 className="text-sm leading-5 font-semibold text-foreground">{title}</h2>
            {description && (
              <p className="mt-0.5 max-w-[68ch] text-xs leading-4 text-muted-foreground">{description}</p>
            )}
          </div>
          {badge && <div className="shrink-0">{badge}</div>}
        </header>
        <div className="divide-y divide-border">{children}</div>
        {footer && <div className="border-t border-border px-1 py-3">{footer}</div>}
      </section>
    </SectionMatchContext.Provider>
  );
}

export interface SettingRowProps {
  label: string;
  /** 说明文字：这个开关实际做什么 / 改了会发生什么 */
  hint?: ReactNode;
  htmlFor?: string;
  /** 搜索别名（标题之外的词，如 `模型 上下文 窗口 context`） */
  keywords?: string;
  /** 控件右侧的轻量操作（获取列表 / 刷新目录） */
  action?: ReactNode;
  /** 控件换行到标签下方（多行控件：请求头、滑块、记忆列表） */
  wide?: boolean;
  /** 子设置：缩进一层，挂在上一行的开关下面 */
  nested?: boolean;
  /** 覆盖右列宽度（默认 288px） */
  controlClassName?: string;
  children: ReactNode;
}

export function SettingRow({
  label,
  hint,
  htmlFor,
  keywords,
  action,
  wide = false,
  nested = false,
  controlClassName,
  children,
}: SettingRowProps) {
  const { query, match } = useSettingsSearch();
  const inMatchedSection = useSectionMatched();
  const hit = match(label, keywords);
  // 分区标题命中时整节保留；否则逐行过滤（未命中返回 null，供分区统计剩余行数）
  if (query && !inMatchedSection && !hit) return null;

  const heading = (
    <div className="min-w-0">
      <Label htmlFor={htmlFor} className="text-xs font-medium text-foreground">
        {label}
      </Label>
      {hint && <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{hint}</div>}
    </div>
  );

  return (
    <div
      data-setting-row
      className={cn(
        'px-1 py-3',
        nested && 'pl-7',
        wide
          ? 'flex flex-col gap-2'
          : 'flex flex-col gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-6',
      )}
    >
      {/* 宽行（多行控件）把操作放到标题行右侧，否则它会掉到控件下方 */}
      {wide ? (
        <div className="flex items-start justify-between gap-3">
          {heading}
          {action && <div className="shrink-0">{action}</div>}
        </div>
      ) : (
        heading
      )}
      <div
        className={cn(
          'flex min-w-0 items-center gap-2',
          !wide && 'sm:justify-self-end',
          !wide && (controlClassName ?? 'sm:w-72'),
          wide && 'w-full',
        )}
      >
        <div className="min-w-0 flex-1">{children}</div>
        {!wide && action}
      </div>
    </div>
  );
}

export interface ToggleRowProps {
  label: string;
  hint?: ReactNode;
  keywords?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  /** 子开关：缩进一层，表明它挂在上一个开关下面 */
  nested?: boolean;
  /** 稳定的测试锚点（可选，不传则不影响既有用法） */
  testId?: string;
}

export function ToggleRow({
  label,
  hint,
  keywords,
  checked,
  onCheckedChange,
  disabled,
  nested = false,
  testId,
}: ToggleRowProps) {
  const { query, match } = useSettingsSearch();
  const inMatchedSection = useSectionMatched();
  const hit = match(label, keywords);
  const id = useId();
  if (query && !inMatchedSection && !hit) return null;

  // 整行可点：label 通过 htmlFor 关联到开关按钮，命中区不再只有 32×18 的小轨道
  return (
    <div data-setting-row className={cn('flex items-start gap-4 px-1 py-3', nested && 'pl-7')}>
      <div className="min-w-0 flex-1">
        <Label htmlFor={id} className="text-xs font-medium text-foreground">
          {label}
        </Label>
        {hint && <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{hint}</div>}
      </div>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={label}
        data-testid={testId}
        className="mt-0.5"
      />
    </div>
  );
}

/** 标签行右侧的轻量文字操作 */
export function InlineAction({
  onClick,
  disabled,
  busy,
  icon: Icon,
  children,
  title,
}: {
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  icon: React.ComponentType<{ className?: string }>;
  children: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-xs whitespace-nowrap text-accent hover:bg-accent-muted disabled:pointer-events-none disabled:opacity-40"
    >
      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Icon className="h-3 w-3" />}
      {children}
    </button>
  );
}
