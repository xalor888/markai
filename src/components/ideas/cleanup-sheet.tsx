/**
 * 简单清理面板：勾选 → 「生成清理方案」→ 交给 Agent 走暂存/确认链路。
 *
 * 关键约束：这里**没有删除按钮**。用户勾完只会得到一段指令，
 * 真正的删除仍然要经过 Agent 的提议 → 界面确认。这不是"少做一步"，
 * 而是整个产品唯一允许的删除路径。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Link2Off, Loader2, ScanLine, Sparkles } from 'lucide-react';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useBookmarkStore } from '@/stores/bookmarkStore';
import {
  buildCleanupPrompt,
  CLEANUP_DEFAULT_SELECTION,
  computeCleanupCategories,
  impactCount,
  pendingProbeKinds,
  type BrokenProbeSummary,
  type CleanupKind,
  type CleanupSelection,
} from '@/lib/ideas/cleanup';
import { probeBrokenLinks, PROBE_DEFAULT_MAX } from '@/lib/ideas/probe-links';
import { flattenBookmarks } from '@/lib/bookmarks/timeline';
import { pushToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export function CleanupSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const roots = useBookmarkStore((s) => s.roots);
  const [selection, setSelection] = useState<CleanupSelection>(CLEANUP_DEFAULT_SELECTION);
  const [probing, setProbing] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [probed, setProbed] = useState<BrokenProbeSummary | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);

  // 面板关闭时跳过整库扫描：Workspace 常驻挂载本组件，关闭态每次 roots 变动都不应白跑全树遍历
  const categories = useMemo(
    () => (open ? computeCleanupCategories(roots, Date.now(), probed) : []),
    [open, roots, probed],
  );
  const total = impactCount(categories, selection);
  const pending = pendingProbeKinds(categories, selection);
  const prompt = buildCleanupPrompt(categories, selection);

  /*
   * 书签树变了，旧检测结论就作废。
   *
   * 用"参与检测的 http 链接 id 集合"做签名，而不是数组引用：书签重命名、
   * 移动文件夹都会触发 roots 更新，但那些书签的可达性没有变，没必要让用户
   * 白等一次几分钟的检测。只有增删/改 URL 才真正需要重测。
   * 面板关闭且从未跑过检测时直接返回空串，避免每次书签改动都展平整棵树拼接大字符串。
   */
  const probeSignature = useMemo(
    () =>
      open || probed !== undefined
        ? flattenBookmarks(roots)
            .filter((it) => /^https?:\/\//i.test(it.url))
            .map((it) => `${it.id}:${it.url}`)
            .join('\n')
        : '',
    [open, probed, roots],
  );
  const lastSignature = useRef(probeSignature);
  useEffect(() => {
    if (lastSignature.current === probeSignature) return;
    lastSignature.current = probeSignature;
    abortRef.current?.abort();
    setProbed(undefined);
  }, [probeSignature]);

  // 关闭面板时停掉在跑的探测：几百条链接会持续十几秒，不该在后台占着网络
  useEffect(() => {
    if (open) return;
    abortRef.current?.abort();
  }, [open]);

  const toggle = (kind: CleanupKind) => {
    setSelection((prev) => ({ ...prev, [kind]: !prev[kind] }));
  };

  /*
   * 断链检测在这里真跑，不再"把用户踢去聊天等 Agent"。
   *
   * 原来的实现只发一条聊天指令就关面板，而 `probed` 永远是 undefined：
   * 用户回来看到的还是「待检测」，勾了断链就永远生成不了方案——这条路是死的。
   *
   * 现在：并发池 + 可取消 + 实时进度，只把**确定打不开**的计入 N；
   * 403/限流/5xx 单独计数并在界面上说明，避免把付费墙当成死链。
   */
  const probe = async () => {
    const items = flattenBookmarks(roots)
      .filter((it) => /^https?:\/\//i.test(it.url))
      .map((it) => ({ id: it.id, url: it.url }));
    if (items.length === 0) {
      pushToast('库里没有可检测的链接', { description: '非 http(s) 书签不参与断链检测。' });
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setProbing(true);
    setProgress({ done: 0, total: Math.min(items.length, PROBE_DEFAULT_MAX) });
    try {
      const result = await probeBrokenLinks(items, {
        signal: controller.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      if (result.cancelled) {
        setProbed(undefined);
        pushToast('已取消检测', { description: '断链仍未检测，生成方案前需要重跑。' });
        return;
      }
      setProbed({
        count: result.dead,
        sampleIds: result.sampleIds,
        unknown: result.unknown,
        truncated: result.truncated,
      });
      if (result.dead === 0) {
        pushToast('没有发现断链', {
          description:
            result.unknown > 0
              ? `${result.total} 条可检测，其中 ${result.unknown} 条 403/超时/服务端错误未计入。`
              : `已检测 ${result.total} 条，全部可访问。`,
        });
      }
    } catch (e) {
      pushToast('检测失败', {
        description: e instanceof Error ? e.message : String(e),
        variant: 'destructive',
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setProbing(false);
      setProgress(null);
    }
  };

  const cancelProbe = () => {
    abortRef.current?.abort();
  };

  const submit = () => {
    if (!prompt) {
      pushToast('先勾选要清理的类别', { variant: 'destructive' });
      return;
    }
    if (pending.length > 0) {
      pushToast('断链还没检测', { description: '先点「检测链接」，检测完再生成方案。', variant: 'destructive' });
      return;
    }
    document.dispatchEvent(new CustomEvent('markai:agent-prompt', { detail: prompt }));
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="简单清理"
      description="勾选要处理的类别，生成方案交给 Agent。删除仍需要你确认。"
      width="w-[440px]"
      testId="cleanup-sheet"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground" data-testid="cleanup-impact">
            将影响 <span className="font-medium text-foreground tabular-nums">{total}</span> 条
            {pending.length > 0 && <span className="text-muted-foreground/70">（另有待检测项未计入）</span>}
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)} data-testid="cleanup-cancel" aria-label="取消清理">
              取消
            </Button>
            <Button size="sm" onClick={submit} data-testid="cleanup-generate" aria-label="生成清理方案">
              <Sparkles className="h-3 w-3" />
              生成清理方案
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-2">
        {categories.map((cat) => {
          const checked = selection[cat.kind];
          const unknown = cat.count === null;
          return (
            <div
              key={cat.kind}
              className={cn(
                'rounded-md border p-2.5 transition-colors',
                checked ? 'border-accent/40 bg-accent/[0.04]' : 'border-border',
              )}
            >
              <div className="flex items-start gap-2">
                {/*
                 * 复选框与标题在 <label> 里，操作按钮在 label 外。
                 * 之前整张卡片都是 label：点「检测链接」会冒泡到 label，
                 * 顺带把断链这一项取消勾选——按钮看着生效了，实际把选择弄丢了。
                 */}
                <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(cat.kind)}
                    data-testid={`cleanup-check-${cat.kind}`}
                    aria-label={`选择 ${cat.label}`}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="text-xs font-medium">{cat.label}</span>
                      {unknown ? (
                        <span className="rounded-sm bg-muted px-1 py-px text-2xs text-muted-foreground">待检测</span>
                      ) : (
                        <span className="rounded-sm bg-muted px-1 py-px text-2xs text-muted-foreground tabular-nums">
                          {cat.count} 条
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block text-2xs text-muted-foreground">{cat.description}</span>
                    {cat.hint && (
                      <span className="mt-0.5 block text-2xs leading-4 text-muted-foreground/80" data-testid="cleanup-hint">
                        {cat.hint}
                      </span>
                    )}
                  </span>
                </label>
              </div>
              <div className="mt-1.5 pl-5">
                {cat.kind === 'broken' && checked && (unknown || probing) && (
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void probe()}
                      disabled={probing}
                      data-testid="cleanup-probe"
                      aria-label="检测链接"
                    >
                      {probing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Link2Off className="h-3 w-3" />}
                      {probing ? '检测中' : '检测链接'}
                    </Button>
                    {probing && (
                      <>
                        <span className="text-2xs tabular-nums text-muted-foreground" data-testid="cleanup-progress">
                          {progress ? `${progress.done}/${progress.total}` : '准备中'}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={cancelProbe}
                          data-testid="cleanup-probe-cancel"
                          aria-label="取消检测"
                        >
                          取消
                        </Button>
                      </>
                    )}
                  </div>
                )}
                {/* 检测完还要能重测：站点可能刚好在维护，或者用户刚清理过一批 */}
                {cat.kind === 'broken' && checked && !unknown && !probing && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void probe()}
                    data-testid="cleanup-reprobe"
                    aria-label="重新检测链接"
                  >
                    <Link2Off className="h-3 w-3" />
                    重新检测
                  </Button>
                )}
              </div>
            </div>
          );
        })}
        {total > 0 && pending.length === 0 && (
          <p className="flex items-center gap-1 text-2xs text-muted-foreground">
            <CheckCircle2 className="h-3 w-3 text-accent" />
            已勾选 {categories.filter((c) => selection[c.kind]).length} 类，生成后先列出来给你确认。
          </p>
        )}
        {pending.length > 0 && (
          <p className="flex items-center gap-1 text-2xs text-muted-foreground">
            <ScanLine className="h-3 w-3" />
            断链需要先检测才知道数量，未计入「将影响」。
          </p>
        )}
      </div>
    </Dialog>
  );
}
