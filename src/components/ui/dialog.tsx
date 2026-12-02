import { X } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { usePresence } from '@/lib/ui/use-presence';

/**
 * 模态对话框：无阴影，靠 1px 边框 + 遮罩分层。
 * 容器圆角 8px（rounded-lg），符合"容器上限 8px"规范。
 * 原生行为：Esc 关闭、背景滚动锁定、焦点陷阱（Tab 循环）。
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  width = 'w-[420px]',
  testId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  width?: string;
  /** 稳定锚点：e2e 用它定位，不依赖文案（改文案不该让测试变红） */
  testId?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const presence = usePresence(open);

  /*
   * 告诉全局"有模态开着"。
   *
   * toast 是 `z-[100]`、对话框是 `z-50`，所以 toast 永远压在对话框上面。
   * 面板较矮时它会正好盖住底部那排按钮（截图里「看看这个库 / 刷新 / 关闭」被挡）。
   * 用计数器而不是布尔值：Dialog 可以嵌套（确认框套在面板上），
   * 布尔值会在内层关闭时提前清掉，外层又变回被遮住。
   */
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    const next = Number(root.dataset.mkDialogCount ?? '0') + 1;
    root.dataset.mkDialogCount = String(next);
    return () => {
      const left = Math.max(0, Number(root.dataset.mkDialogCount ?? '1') - 1);
      if (left === 0) delete root.dataset.mkDialogCount;
      else root.dataset.mkDialogCount = String(left);
    };
  }, [open]);

  // Esc 关闭 + 锁定背景滚动 + 打开聚焦面板 + 关闭还原焦点（原生对话框行为）
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    const prevFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    const onKey = (e: globalThis.KeyboardEvent) => {
      // IME 组合输入中按 Esc（取消拼音候选）不应关闭对话框
      if (e.isComposing) return;
      if (e.key === 'Escape') onOpenChange(false);
    };
    window.addEventListener('keydown', onKey);
    // 打开时聚焦：子组件声明了 autoFocus（如"取消"按钮）则优先聚焦它，
    // 否则聚焦面板（键盘用户直接进入对话框）
    const auto = panelRef.current?.querySelector<HTMLElement>('[autofocus]');
    if (auto) auto.focus();
    else panelRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
      // 关闭后焦点还给触发元素（键盘用户保持操作位置）
      prevFocus?.focus();
    };
  }, [open, onOpenChange]);

  if (!presence.mounted) return null;

  /** 焦点陷阱：Tab / Shift+Tab 在对话框内循环 */
  const onPanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !panelRef.current) return;
    const focusables = panelRef.current.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center p-4',
        presence.state === 'closed' && 'pointer-events-none',
      )}
    >
      <div className="animate-fade-in absolute inset-0 bg-black/30" onClick={() => onOpenChange(false)} />
      <div
        ref={panelRef}
        role="dialog"
        data-testid={testId}
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
        className={cn(
          // 对话框是浮层：用玻璃层（下面压着书签列表，能糊出层次）。
          // v2 用 0.98 的轻微缩放入场（180ms，只动 transform/opacity）。
          // 面板本身不滚：滚动放在内层，液态玻璃的 ::before 高光边才不会跟着内容滚走。
          'markai-glass markai-glass-liquid mk-glass-2 mk-panel relative max-w-[calc(100vw-32px)] overflow-hidden rounded-lg outline-none',
          width,
        )}
        data-state={presence.state}
      >
        <div className="flex max-h-[calc(100vh-32px)] flex-col p-4">
          <div className="mb-3.5 flex shrink-0 items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">{title}</h2>
              {description && (
                /* 说明文字不截断：截断会把「为什么」藏起来，只能靠 title 悬浮才看得到 */
                <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
              )}
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="-mt-0.5 -mr-0.5 shrink-0 rounded-sm p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              aria-label="关闭"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {/*
           * 内容区独立滚动，操作区固定在底部。
           *
           * 旧实现把 children + footer 放在同一个滚动容器里：880px 高的视口里
           * 整理记录较长的列表会把「关闭 / 应用 / 放弃」推到视口外，用户得先滚到底
           * 才能操作。footer 不在滚动区里，任何视口高度下都能直接点到。
           */}
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
          {footer && (
            <div className="mt-4 flex shrink-0 items-center justify-end gap-2 border-t border-border/60 pt-3">
              {footer}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
