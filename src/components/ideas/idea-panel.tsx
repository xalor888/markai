/**
 * 「点子」面板：一个会观察书签库、能直接往下做事的个人 Agent 入口。
 *
 * 结构：抽屉（右侧滑入），三组——现在可做 / 需要 AI / 已忽略。
 *  · 「开始」= 把 prompt 发给 Agent 并关面板。点子不是终点，是"把这句话填进输入框"。
 *  · 「忽略」= 记入 7 天冷却，然后从当前列表移除（不刷新，避免整块跳动）。
 *  · 「刷新」= round+1 并清空冷却，重新生成。
 *
 * 为什么用自定义事件（`markai:agent-prompt`）而不是直接 import aiStore：
 * 面板可能挂在侧边栏/完整页两种容器里，而 Agent 的 send 需要容器上下文。
 * 事件让"谁发"和"谁执行"解耦，workspace 里只加一个监听即可。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Lightbulb,
  Loader2,
  LocateFixed,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useBookmarkStore } from '@/stores/bookmarkStore';
import { useConfigStore } from '@/stores/configStore';
import { generateIdeas, hasIdeaGenerator, ideaToPrompt, type Idea } from '@/lib/features/ideas';
import { clearSeenIdeas, markIdeaSeen, readSeenCount, unmarkIdeaSeen } from '@/lib/ideas/register';
import { buildLibraryProfile, describeLibrary } from '@/lib/ideas/rules';
import { getMemories } from '@/lib/ai/memory';
import { useIdeasStore } from '@/stores/ideasStore';
import { cn } from '@/lib/utils';

const EFFORT_LABEL: Record<Idea['effort'], string> = {
  quick: '很快',
  medium: '几分钟',
  deep: '需要一会儿',
};

/** 把 prompt 交给 workspace 的 Agent（workspace.tsx 里监听） */
function dispatchPrompt(prompt: string) {
  document.dispatchEvent(new CustomEvent('markai:agent-prompt', { detail: prompt }));
}

function IdeaCard({
  idea,
  onStart,
  onIgnore,
  onReveal,
}: {
  idea: Idea;
  onStart: (idea: Idea) => void;
  onIgnore: (idea: Idea) => void;
  onReveal: (bookmarkId: string) => void;
}) {
  return (
    <article
      data-testid={`idea-card-${idea.id}`}
      /*
       * 卡片用玻璃层：面板本身是 .mk-glass-2，卡片如果还是实心 bg-card，
       * 就会变成"玻璃上贴一张白纸"——面板的折射在卡片处断掉。
       * 这里用半透明底 + 内高光，让卡片的边缘也有厚度。
       */
      className={cn(
        'group relative overflow-hidden rounded-[12px] p-3 transition-colors',
        'border border-white/55 bg-card/45 backdrop-blur-sm',
        'shadow-[inset_0_1px_0_rgb(255_255_255/0.75),0_1px_2px_rgb(16_24_40/0.05)]',
        'hover:border-accent/45 hover:bg-card/60',
        'dark:border-white/10 dark:bg-white/[0.055] dark:hover:border-accent/40 dark:hover:bg-white/[0.08]',
      )}
    >
      {/* 左上角镜面：和设置页卡片同一套语言，玻璃才像同一块材质 */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_80%_at_0%_0%,rgb(255_255_255/0.5),transparent_46%)] dark:bg-[radial-gradient(120%_80%_at_0%_0%,rgb(255_255_255/0.08),transparent_46%)]"
      />
      <div className="flex items-start gap-2">
        <span className="relative mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-white/60 bg-card/70 text-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.9)] dark:border-white/12 dark:bg-white/[0.08]">
          {idea.source === 'model' ? <Sparkles className="h-3 w-3" /> : <Lightbulb className="h-3 w-3" />}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-xs leading-4 font-medium">{idea.title}</h3>
          <p className="mt-0.5 text-2xs leading-4 text-muted-foreground">{idea.body}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground/80">
            {idea.count !== undefined && (
              <span className="rounded-sm bg-muted px-1 py-px tabular-nums">影响 {idea.count} 条</span>
            )}
            <span className="rounded-sm bg-muted px-1 py-px">{EFFORT_LABEL[idea.effort]}</span>
            {idea.source === 'model' && <span className="rounded-sm bg-accent/10 px-1 py-px text-accent">模型</span>}
          </div>
          {idea.evidence.length > 0 && (
            <ul className="mt-1.5 space-y-1">
              {idea.evidence.slice(0, 2).map((ev, i) => (
                <li key={i} className="text-2xs leading-4 text-muted-foreground/70">
                  <span>· {ev.text}</span>
                  {/*
                   * 样本做成可点的条目：这是"点子可信"的唯一硬证据。
                   * 只显示数字的话，用户还得自己去搜，等于没给依据。
                   */}
                  {ev.samples && ev.samples.length > 0 && (
                    <ul className="mt-1 flex flex-wrap gap-1">
                      {ev.samples.slice(0, 3).map((sample) => (
                        <li key={sample.id}>
                          <button
                            type="button"
                            onClick={() => onReveal(sample.id)}
                            className="flex max-w-[190px] items-center gap-1 rounded-sm border border-border/70 bg-background/60 px-1.5 py-0.5 text-2xs text-foreground/80 transition-colors hover:border-accent/50 hover:bg-accent/10 hover:text-accent"
                            title={`在树中显示：${sample.title}`}
                            data-testid={`idea-sample-${idea.id}-${sample.id}`}
                            aria-label={`在树中显示 ${sample.title}`}
                          >
                            <LocateFixed className="h-3 w-3 shrink-0 opacity-70" />
                            <span className="min-w-0 truncate">{sample.title || '(无标题)'}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <Button size="sm" onClick={() => onStart(idea)} data-testid={`idea-start-${idea.id}`} aria-label={`开始：${idea.title}`}>
          开始
          <ChevronRight className="h-3 w-3" />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onIgnore(idea)}
          data-testid={`idea-ignore-${idea.id}`}
          aria-label={`忽略：${idea.title}`}
        >
          忽略
        </Button>
        {/*
         * 说明「开始」到底做了什么。用户点下去面板就关了，
         * 不给这句话，他会以为只是把一句话填进输入框、Agent 还得自己找一遍。
         */}
        <span className="ml-auto text-2xs text-muted-foreground/70">带上样本交给 Agent</span>
      </div>
    </article>
  );
}

export function IdeaPanel() {
  const open = useIdeasStore((s) => s.open);
  const setOpen = useIdeasStore((s) => s.setOpen);
  const roots = useBookmarkStore((s) => s.roots);
  const config = useConfigStore((s) => s.config);
  const [ideas, setIdeas] = useState<Idea[]>([]);
  const [ignored, setIgnored] = useState<Idea[]>([]);
  const [loading, setLoading] = useState(false);
  const [round, setRound] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  /** 冷却表里还有多少条：解释"库很干净"为什么可能是冷却造成的 */
  const [seenCount, setSeenCount] = useState(0);

  /*
   * 库画像：面板顶部那一行「N 条书签 · M 条重复 · 一年没开 K 条」。
   *
   * 直接从当前树算，不额外存盘——它是"此刻看到的库"，跟着书签变动即时更新，
   * 不需要等一次刷新。`describeLibrary` 里每个数字都来自真实统计。
   */
  const profile = useMemo(() => buildLibraryProfile(roots, Date.now()), [roots]);
  const profileLine = useMemo(() => describeLibrary(profile), [profile]);

  const load = useCallback(
    async (nextRound: number) => {
      setLoading(true);
      setNote(null);
      try {
        /*
         * 习惯（长期记忆）必须真的读出来传下去。
         * 以前这里写死 `habits: []`，模型增强等于在瞎猜——
         * 用户明明在「长期记忆」里写了"设计类放 Design 文件夹"，点子却完全不知道。
         */
        const memories = await getMemories().catch(() => []);
        const habits = memories.filter((m) => m.enabled).map((m) => m.content);
        const result = await generateIdeas({
          roots,
          habits,
          seenIds: [],
          round: nextRound,
        });
        setIdeas(result.ideas);
        if (result.note) setNote(result.note);
        setSeenCount(await readSeenCount().catch(() => 0));
        if (result.ideas.length === 0 && !hasIdeaGenerator()) {
          setNote('点子助手未启用：当前只显示规则生成的建议。');
        }
      } finally {
        setLoading(false);
      }
    },
    [roots],
  );

  /*
   * 打开时才生成：不在后台常驻扫描全库，用户不看就不花这个 CPU。
   *
   * 但书签树是异步加载的：面板可能在 `roots` 还是空数组时就打开了。
   * 之前只依赖 `open`，于是空库被判成"库很干净"，树加载完也不再重算——
   * 画像里的数字明明有值，下面却写着没有可做的事。
   * 这里用「库规模签名」作为第二个触发条件：树到了/条数变了就重算一次。
   */
  const librarySignature = useMemo(() => {
    let bookmarks = 0;
    let folders = 0;
    const walk = (node: chrome.bookmarks.BookmarkTreeNode) => {
      if (node.url) bookmarks++;
      else {
        folders++;
        for (const child of node.children ?? []) walk(child);
      }
    };
    for (const root of roots) walk(root);
    return `${bookmarks}:${folders}`;
  }, [roots]);

  const lastSignature = useRef('');
  useEffect(() => {
    if (!open) return;
    if (librarySignature === '0:0') return; // 树还没到，等下一次
    if (lastSignature.current === librarySignature) return;
    lastSignature.current = librarySignature;
    void load(round);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, librarySignature]);

  const start = (idea: Idea) => {
    void markIdeaSeen(idea.id);
    setIdeas((prev) => prev.filter((i) => i.id !== idea.id));
    dispatchPrompt(ideaToPrompt(idea));
    setOpen(false);
  };

  const ignore = (idea: Idea) => {
    void markIdeaSeen(idea.id);
    setIgnored((prev) => [idea, ...prev]);
    setIdeas((prev) => prev.filter((i) => i.id !== idea.id));
  };

  /** 撤销忽略：把点子放回列表，并删掉冷却记录（否则它 7 天内还是不会出现） */
  const undoIgnore = (idea: Idea) => {
    void unmarkIdeaSeen(idea.id);
    setIgnored((prev) => prev.filter((i) => i.id !== idea.id));
    setIdeas((prev) => (prev.some((i) => i.id === idea.id) ? prev : [idea, ...prev]));
  };

  /** 点样本 → 在树里定位（同时关掉面板，否则遮罩挡住了树） */
  const reveal = (bookmarkId: string) => {
    useBookmarkStore.getState().revealInTree(bookmarkId);
    setOpen(false);
  };

  /**
   * 「看看这个库」：不给固定任务，直接把库的现状交给 Agent 自由发挥。
   *
   * 卡片式点子是"规则认为该做的事"，但个人 Agent 的价值恰恰在于
   * 用户可以说"你觉得我这个库怎么样"。这条把画像一起带上，
   * Agent 不用重新扫一遍，也不会拿一个空泛的问题去猜。
   */
  const askAboutLibrary = () => {
    const lines = [
      '帮我整体看看这个书签库，指出最值得先处理的三件事。先只给判断和理由，不要动任何书签。',
      '',
      `当前统计：${profileLine}`,
      profile.topFolders.length > 0
        ? `最满的文件夹：${profile.topFolders.map((f) => `${f.title}（${f.count} 条）`).join('、')}`
        : '',
      profile.topDomains.length > 0
        ? `收藏最多的站点：${profile.topDomains.map((d) => `${d.host}（${d.count} 条）`).join('、')}`
        : '',
    ].filter(Boolean);
    dispatchPrompt(lines.join('\n'));
    setOpen(false);
  };

  const refresh = async () => {
    await clearSeenIdeas();
    const next = round + 1;
    setRound(next);
    setIgnored([]);
    await load(next);
  };

  /*
   * 分组：规则点子（现在可做）/ 模型点子（需要 AI）——但模型点子也可能没有 AI 配置时不存在。
   * 「已忽略」是本次会话里忽略的，刷新后清空。
   */
  const { actionable, aiIdeas } = useMemo(() => {
    const actionable: Idea[] = [];
    const aiIdeas: Idea[] = [];
    for (const idea of ideas) (idea.source === 'model' ? aiIdeas : actionable).push(idea);
    return { actionable, aiIdeas };
  }, [ideas]);

  const clean = ideas.length === 0 && ignored.length === 0 && !loading;

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="点子"
      description="观察你的书签库，提几个现在就能做的事。点「开始」会让 Agent 接着做，删除仍需你确认。"
      width="w-[460px]"
      testId="idea-panel"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={askAboutLibrary}
            data-testid="idea-ask-library"
            aria-label="让 Agent 整体看看这个书签库"
            title="不带固定任务，让 Agent 自己判断这个库该先做什么"
          >
            <Sparkles className="h-3 w-3" />
            看看这个库
          </Button>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void refresh()}
              disabled={loading}
              data-testid="idea-refresh"
              aria-label="刷新点子"
            >
              <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
              刷新
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)} data-testid="idea-close" aria-label="关闭点子面板">
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className="max-h-[min(60vh,520px)] space-y-3 overflow-y-auto pr-0.5">
        {/*
         * 库的当前状态：一句话 + 四个关键数字。
         *
         * 点子面板以前只有一列卡片，用户看完不知道"这个库整体怎么样"，
         * 也无法判断这些建议是不是值得做。把画像放在最上面，
         * 卡片里的每个数字就有了参照——"37 条重复"到底是多是少，一眼能判断。
         */}
        {profile.total > 0 && (
          <div
            className="relative overflow-hidden rounded-[12px] border border-white/55 bg-card/40 px-3 py-2.5 backdrop-blur-sm dark:border-white/10 dark:bg-white/[0.05]"
            data-testid="idea-library-profile"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_80%_at_0%_0%,rgb(255_255_255/0.45),transparent_46%)] dark:bg-[radial-gradient(120%_80%_at_0%_0%,rgb(255_255_255/0.07),transparent_46%)]"
            />
            <p className="relative text-2xs leading-4 text-muted-foreground" data-testid="idea-library-line">
              {profileLine}
            </p>
            <dl className="relative mt-2 grid grid-cols-4 gap-2 text-center">
              {[
                { label: '重复', value: profile.duplicateExtra, warn: profile.duplicateExtra > 0 },
                { label: '一年没开', value: profile.staleCount, warn: profile.staleCount > 0 },
                { label: '深层', value: profile.deepCount, warn: profile.deepCount > 0 },
                { label: '根下', value: profile.unfiledCount, warn: profile.unfiledCount > 0 },
              ].map((cell) => (
                <div key={cell.label}>
                  <dd
                    className={cn(
                      'text-sm leading-5 font-semibold tabular-nums',
                      cell.warn ? 'text-accent' : 'text-foreground/70',
                    )}
                  >
                    {cell.value}
                  </dd>
                  <dt className="text-2xs text-muted-foreground/70">{cell.label}</dt>
                </div>
              ))}
            </dl>
          </div>
        )}

        {note && (
          <p className="rounded-sm border border-border bg-muted/40 px-2 py-1.5 text-2xs text-muted-foreground">{note}</p>
        )}

        {loading && ideas.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-2xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            正在看书签库…
          </div>
        ) : clean ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center">
            <Sparkles className="h-6 w-6 text-accent/60" />
            <p className="text-xs font-medium">库很干净</p>
            <p className="max-w-[280px] text-2xs leading-4 text-muted-foreground">
              {/*
               * 这句话以前是写死的「没有发现重复、空文件夹或长期未打开的书签」，
               * 但上面画像卡片可能正显示「2 条重复」——两处互相打脸。
               * 现在只断言"规则没找到可做的事"，并如实说冷却表挡掉了多少条。
               */}
              {seenCount > 0
                ? `没有新的可做的事。还有 ${seenCount} 条点子在处理冷却里（7 天后重新出现），点「刷新」可以立刻看。`
                : '按当前规则没找到需要处理的地方。'}
            </p>
            <Button size="sm" variant="outline" onClick={() => void refresh()} data-testid="idea-scan-again" aria-label="再扫描一次">
              再扫描一次
            </Button>
          </div>
        ) : (
          <>
            {actionable.length > 0 && (
              <section className="space-y-2">
                <h2 className="flex items-center gap-2 px-0.5 text-2xs font-semibold tracking-[0.12em] text-muted-foreground/80">
                  现在可做
                  <span className="h-px flex-1 bg-gradient-to-r from-border to-transparent" />
                  <span className="tabular-nums text-muted-foreground/60">{actionable.length}</span>
                </h2>
                {actionable.map((idea) => (
                  <IdeaCard key={idea.id} idea={idea} onStart={start} onIgnore={ignore} onReveal={reveal} />
                ))}
              </section>
            )}
            {aiIdeas.length > 0 && (
              <section className="space-y-2">
                <h2 className="flex items-center gap-2 px-0.5 text-2xs font-semibold tracking-[0.12em] text-muted-foreground/80">
                  需要 AI
                  <span className="h-px flex-1 bg-gradient-to-r from-border to-transparent" />
                  <span className="tabular-nums text-muted-foreground/60">{aiIdeas.length}</span>
                </h2>
                {aiIdeas.map((idea) => (
                  <IdeaCard key={idea.id} idea={idea} onStart={start} onIgnore={ignore} onReveal={reveal} />
                ))}
              </section>
            )}
            {ignored.length > 0 && (
              <section className="space-y-2">
                <h2 className="flex items-center gap-2 px-0.5 text-2xs font-semibold tracking-[0.12em] text-muted-foreground/80">
                  已忽略
                  <span className="h-px flex-1 bg-gradient-to-r from-border to-transparent" />
                  <span className="tabular-nums text-muted-foreground/60">{ignored.length}</span>
                </h2>
                {ignored.map((idea) => (
                  <div
                    key={idea.id}
                    className="flex items-center gap-2 rounded-sm border border-dashed border-border px-2 py-1.5"
                  >
                    <Trash2 className="h-3 w-3 shrink-0 text-muted-foreground/60" />
                    <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">{idea.title}</span>
                    <button
                      type="button"
                      onClick={() => undoIgnore(idea)}
                      className="shrink-0 rounded-sm px-1.5 py-px text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                      data-testid={`idea-undo-${idea.id}`}
                      aria-label={`撤销忽略：${idea.title}`}
                    >
                      撤销
                    </button>
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
