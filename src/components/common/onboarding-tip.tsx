import { useEffect, useState } from 'react';
import { X, ArrowRight, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';

const HINTED_KEY = 'markai.hinted.workspaceTour';

const STEPS: { title: string; body: string }[] = [
  {
    title: '整理记录在「更多」菜单里',
    body: '在顶栏「更多 → 整理记录」查看自动整理的每条去向，失败项可重试，单条可撤销。',
  },
  {
    title: '整理结果先进入暂存区',
    body: '自动整理的结果默认放入「自动整理」暂存区，确认后再移入目标文件夹，未确认前不改动原有目录。',
  },
  {
    title: '所有改动可撤销',
    body: 'Agent 操作后可在聊天面板顶部点「撤销」回退；自动整理记录可在整理记录里逐条撤销。',
  },
];

/**
 * 首次打开完整页时的三步提示条。
 *
 * 为什么是「底部一条」而不是遮罩高亮导览：顶栏那几个图标本来就不显眼，
 * 用遮罩把界面压暗、还要点三下才能用，对「我只想赶紧整理一下书签」的人是净负担。
 * 一条可跳过的横幅能说清同样的事，且不挡任何操作。
 *
 * 只显示一次（写 `markai.hinted.workspaceTour`），跳过与看完都算看过。
 */
export function OnboardingTip({ onGoOrganize }: { onGoOrganize?: () => void }) {
  /*
   * 告诉全局"底部有 40px 常驻条"。
   *
   * toast 是 `fixed bottom-4` 居中浮层，而这条引导条常驻在布局最底部，
   * 两者必然重叠——实测（430px 侧边栏）引导条 top=717 h=40，
   * toast 底边 741，重叠约 24px，正好盖住「整理记录在这里 1/3」那行字。
   * 这里把条的高度写进 CSS 变量，toast 据此抬高；卸载时移除，不留残留。
   */
  const [visible, setVisible] = useState(false);
  const [step, setStep] = useState(0);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--markai-bottom-bar', '2.5rem'); // 与下面 h-10 保持一致
    return () => {
      root.style.removeProperty('--markai-bottom-bar');
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void chrome.storage.local
      .get(HINTED_KEY)
      .then((data) => {
        if (!alive || data[HINTED_KEY] === true) return;
        setVisible(true);
        /*
         * 一显示就记账，而不是等用户点「知道了」。
         *
         * 之前的写法只在关闭时写 key：用户直接切走/关掉页面，这行提示
         * 下次打开又从头来一遍，看起来就是"每次打开都弹"。
         * 提示本身只是一条可忽略的横幅，看过一次就够。
         */
        void chrome.storage.local.set({ [HINTED_KEY]: true }).catch(() => {});
      })
      .catch(() => {
        /* 读不到就不打扰 */
      });
    return () => {
      alive = false;
    };
  }, []);

  const finish = () => {
    setVisible(false);
    void chrome.storage.local.set({ [HINTED_KEY]: true }).catch(() => {});
  };

  if (!visible) return null;
  const current = STEPS[step]!;
  const isLast = step === STEPS.length - 1;

  return (
    /*
     * 40px 单行。重做前它是中栏底部一条 200px 高的"说明书"：占着主内容区、
     * 两行正文、还带"下一步 →"，一屏里同时压着列表和聊天两处内容。
     * 现在只占一行，正文收进 title（悬停可读），点「知道了」永久消失。
     */
    <div
      role="note"
      aria-label="新手提示"
      title={current.body}
      className="animate-fade-in flex h-10 shrink-0 items-center gap-2 border-t border-border bg-muted/40 px-3"
    >
      <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
      <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
        {current.title}
        <span className="ml-1.5 text-2xs text-muted-foreground/70">
          {step + 1}/{STEPS.length}
        </span>
      </p>
      <div className="flex shrink-0 items-center gap-1">
        {onGoOrganize && isLast && (
          <button
            type="button"
            onClick={() => {
              finish();
              onGoOrganize();
            }}
            className="rounded-sm px-1.5 py-0.5 text-2xs text-accent transition-colors hover:bg-accent/10"
          >
            去看看
          </button>
        )}
        <button
          type="button"
          onClick={() => (isLast ? finish() : setStep((s) => s + 1))}
          className={cn(
            'flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs transition-colors',
            isLast ? 'bg-accent text-accent-foreground hover:opacity-90' : 'text-muted-foreground hover:bg-muted',
          )}
        >
          {isLast ? '知道了' : '下一步'}
          {!isLast && <ArrowRight className="h-3 w-3" aria-hidden="true" />}
        </button>
        <button
          type="button"
          onClick={finish}
          aria-label="跳过新手提示"
          className="rounded-sm p-0.5 text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
