/**
 * 设置页「对外接口」分区。
 *
 * 首选入口是「复制给 AI 的提示词」：一键生成含真实路径、真实端口、真实 token、
 * 11 个工具清单、安全边界、故障排查与 `stats` 只读自检的自然语言提示词，
 * 粘贴给 Claude Code / Codex / Cursor 等任意能跑命令的 Agent 就能用。
 *
 * 原有 MCP / CLI / Skills 三种接入方式完整保留作为高级选项；
 * 安全边界一条都不放宽：
 *  · 只监听 127.0.0.1；
 *  · token 只在本机生成，轮换后旧 token 立即失效；
 *  · 写操作默认关闭，删除永远只是「提议」；
 *  · 审计日志可查可清。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, Plug, RefreshCw, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { SettingsSection, SettingRow, ToggleRow } from '@/components/options/setting-primitives';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  EXTERNAL_API_DEFAULT,
  EXTERNAL_STORAGE_KEY,
  type ExternalApiConfig,
  type ExternalAuditEntry,
} from '@/lib/features/external';
import { MIN_TOKEN_LENGTH, generateToken, toolManifest } from '@/lib/external/protocol';
import {
  buildAgentPrompt,
  detectUiLanguage,
  redactPromptToken,
  resolveRuntimePaths,
  type PromptLang,
} from '@/lib/external/prompt';
import {
  appendAudit,
  clearAudit,
  readAudit,
  readExternalConfig,
  writeExternalConfig,
} from '@/lib/external/runtime';
import { pushToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** 审计时间格式：只到分钟，日志不需要秒级精度 */
function fmtTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ExternalSettingsSection() {
  const [config, setConfig] = useState<ExternalApiConfig>(EXTERNAL_API_DEFAULT);
  const [audit, setAudit] = useState<ExternalAuditEntry[]>([]);
  const [copied, setCopied] = useState<'prompt' | 'token' | 'config' | 'mcp' | 'cli' | 'skill' | null>(null);
  const [promptLang, setPromptLang] = useState<PromptLang>(() => detectUiLanguage());
  const [showPreview, setShowPreview] = useState(false);
  const [bridgePathDraft, setBridgePathDraft] = useState('');
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    const [c, a] = await Promise.all([readExternalConfig(), readAudit()]);
    if (c) {
      setConfig(c);
      setBridgePathDraft(c.bridgePath ?? '');
    }
    setAudit(a);
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
    // 另一个窗口改了配置：这里跟着变，避免"两边显示不一致"
    const onChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: chrome.storage.AreaName,
    ) => {
      if (area === 'local' && changes[EXTERNAL_STORAGE_KEY]) void refresh();
    };
    try {
      chrome.storage.onChanged.addListener(onChanged);
      return () => chrome.storage.onChanged.removeListener(onChanged);
    } catch {
      return;
    }
  }, [refresh]);

  const save = async (patch: Partial<ExternalApiConfig>): Promise<ExternalApiConfig> => {
    const next = { ...config, ...patch };
    setConfig(next);
    try {
      await writeExternalConfig(next);
    } catch (e) {
      pushToast('保存对外接口设置失败', {
        description: e instanceof Error ? e.message : String(e),
        variant: 'destructive',
      });
    }
    return next;
  };

  const rotateToken = async () => {
    try {
      const token = generateToken();
      await save({ token, enabled: config.enabled });
      pushToast('已生成新 token', {
        description: '旧 token 立即失效，请重新复制给 AI 的提示词并重启桥。',
        variant: 'success',
      });
    } catch (e) {
      pushToast('无法生成 token', {
        description: e instanceof Error ? e.message : String(e),
        variant: 'destructive',
      });
    }
  };

  const tokenReady = config.token.length >= MIN_TOKEN_LENGTH;
  const resolvedPaths = useMemo(
    () => resolveRuntimePaths(config, bridgePathDraft.trim() ? { bridgePath: bridgePathDraft.trim() } : undefined),
    [config, bridgePathDraft],
  );

  /**
   * 一键「复制给 AI 的提示词」：
   * 若尚未生成 token 或尚未启用对外接口，自动生成本机 token 并启用只读接口
   *（绝不自动开启写操作），再将含真实路径/端口/token 的完整提示词写入剪贴板。
   */
  const copyAgentPrompt = async () => {
    try {
      let current = config;
      let autoEnabled = false;
      const customPath = bridgePathDraft.trim();
      const patch: Partial<ExternalApiConfig> = {};
      if (current.token.length < MIN_TOKEN_LENGTH) {
        patch.token = generateToken();
      }
      if (!current.enabled) {
        patch.enabled = true;
        autoEnabled = true;
      }
      if (customPath && customPath !== current.bridgePath) {
        patch.bridgePath = customPath;
      }
      if (Object.keys(patch).length > 0) {
        current = await save(patch);
      }
      const prompt = buildAgentPrompt({
        config: current,
        bridgePath: resolveRuntimePaths(current).bridgePath,
        lang: promptLang,
      });
      await navigator.clipboard.writeText(prompt);
      setCopied('prompt');
      window.setTimeout(() => setCopied(null), 2_000);
      pushToast(
        autoEnabled ? '已启用对外接口并复制 AI 提示词' : '已复制给 AI 的提示词',
        {
          description: current.allowWrites
            ? '直接粘贴给 Claude Code / Codex / Cursor 即可使用（删除仍需你在界面确认）。'
            : '直接粘贴给任意 AI Agent 即可使用（当前只读模式，如需修改书签请再开启「允许写操作」）。',
          variant: 'success',
        },
      );
    } catch (e) {
      pushToast('复制提示词失败', {
        description: e instanceof Error ? e.message : '浏览器拒绝了剪贴板访问，请展开预览后手动复制。',
        variant: 'destructive',
      });
    }
  };

  const copy = async (kind: 'token' | 'config') => {
    const text =
      kind === 'token'
        ? config.token
        : `node ${resolvedPaths.bridgePath} --ensure --token ${config.token} --port ${config.port}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 1_600);
    } catch {
      pushToast('复制失败', { description: '浏览器拒绝了剪贴板访问，请手动选中复制。', variant: 'destructive' });
    }
  };

  /*
   * 保留原有三种高级接入方式的命令复制：MCP / CLI / Skills。
   */
  const copyCommand = async (kind: 'mcp' | 'cli' | 'skill') => {
    const token = config.token;
    const text =
      kind === 'mcp'
        ? `node ${resolvedPaths.bridgePath} --print-mcp-config --token ${token} --port ${config.port}`
        : kind === 'cli'
          ? `export MARKAI_TOKEN=${token}`
          : 'node tools/install-skill.mjs';
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 1_600);
    } catch {
      pushToast('复制失败', { description: '浏览器拒绝了剪贴板访问，请手动选中复制。', variant: 'destructive' });
    }
  };

  const previewText = useMemo(() => {
    if (!tokenReady) return '';
    try {
      const full = buildAgentPrompt({
        config,
        bridgePath: resolvedPaths.bridgePath,
        lang: promptLang,
      });
      return redactPromptToken(full, config.token);
    } catch {
      return '';
    }
  }, [config, resolvedPaths.bridgePath, promptLang, tokenReady]);

  const tools = toolManifest();

  return (
    <SettingsSection
      id="external"
      icon={Plug}
      title="对外接口"
      description="点一下复制提示词，粘贴给 Claude Code / Codex / Cursor 等任意 AI Agent 就能操作书签。只监听本机，删除需你确认。"
      keywords="提示词 prompt MCP CLI 接口 外部 agent 集成 external api 桥 bridge token"
      badge={
        <span className={cn('text-2xs', config.enabled && tokenReady ? 'text-accent' : 'text-muted-foreground')}>
          {config.enabled && tokenReady ? '已启用' : '未启用'}
        </span>
      }
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            本机桥需要和扩展同时运行。token 只保存在本机。
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void refresh()}
            data-testid="external-refresh"
            aria-label="刷新对外接口状态"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </Button>
        </div>
      }
    >
      <SettingRow
        label="一键接入任意 AI Agent（推荐）"
        keywords="复制 给 AI 的提示词 一键 粘贴 Claude Code Codex Cursor prompt"
        wide
        hint="包含真实启动命令（自动后台常驻）、全部 11 个工具清单、安全边界、故障排查与 stats 只读自检。未开启接口时点击会自动生成本机 token 并启用只读模式。"
      >
        <div className="w-full space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!loaded}
              onClick={() => void copyAgentPrompt()}
              data-testid="external-copy-prompt"
              aria-label="复制给 AI 的提示词"
            >
              {copied === 'prompt' ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {copied === 'prompt' ? '已复制提示词' : '复制给 AI 的提示词'}
            </Button>

            <div
              className="inline-flex items-center rounded-md border border-border bg-muted/30 p-0.5 text-2xs"
              role="group"
              aria-label="提示词语言"
            >
              <button
                type="button"
                onClick={() => setPromptLang('zh')}
                data-testid="external-prompt-lang-zh"
                className={cn(
                  'rounded px-2 py-0.5 transition-colors',
                  promptLang === 'zh'
                    ? 'bg-card font-medium text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                中文
              </button>
              <button
                type="button"
                onClick={() => setPromptLang('en')}
                data-testid="external-prompt-lang-en"
                className={cn(
                  'rounded px-2 py-0.5 transition-colors',
                  promptLang === 'en'
                    ? 'bg-card font-medium text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                English
              </button>
            </div>

            {tokenReady && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setShowPreview((v) => !v)}
                data-testid="external-toggle-preview"
              >
                {showPreview ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                {showPreview ? '收起预览' : '预览内容'}
              </Button>
            )}
          </div>

          {showPreview && previewText && (
            <div className="space-y-1">
              <pre
                className="max-h-56 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-muted-foreground"
                data-testid="external-prompt-preview"
              >
                {previewText}
              </pre>
              <p className="text-2xs text-muted-foreground">
                预览中已对 token 脱敏；点上方按钮复制时会自动填入完整真实 token。
              </p>
            </div>
          )}
        </div>
      </SettingRow>

      <ToggleRow
        label="启用对外接口"
        keywords="启用 开关 mcp cli"
        checked={config.enabled}
        disabled={!loaded}
        onCheckedChange={(v) => {
          // 没 token 就打开 = 一个谁都能调的本机端口；先生成再开
          if (v && !tokenReady) {
            void rotateToken().then(() => save({ enabled: true }));
            return;
          }
          void save({ enabled: v });
        }}
        hint={
          config.enabled
            ? '扩展连接 127.0.0.1 上的本机桥，等待外部调用。'
            : '关闭后不建立连接，外部无法读取书签。'
        }
      />

      <ToggleRow
        label="允许写操作"
        keywords="写 权限 create move rename"
        checked={config.allowWrites}
        onCheckedChange={(v) => void save({ allowWrites: v })}
        hint="允许新建、移动、重命名、改 URL。删除永远只提交提议，仍需你在界面确认。"
        nested
      />

      <SettingRow
        label="本机端口"
        keywords="端口 port 8787"
        hint="本机桥的端口。修改后需重新复制提示词或重启桥，并使用相同的 --port。"
      >
        <Input
          type="number"
          min={1024}
          max={65535}
          value={config.port}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isInteger(n) && n >= 1024 && n <= 65535) void save({ port: n });
          }}
          className="w-24 text-right tabular-nums"
          aria-label="本机端口"
          data-testid="external-port"
        />
      </SettingRow>

      <SettingRow
        label="本机桥脚本路径"
        keywords="路径 path markai-bridge.mjs 脚本"
        wide
        hint="默认自动读取本机真实路径（连接过桥后也会自动同步）；若仓库移到了别处可在此修改，生成的提示词会直接填入这里的值。"
      >
        <Input
          value={bridgePathDraft}
          placeholder={resolvedPaths.bridgePath}
          onChange={(e) => setBridgePathDraft(e.target.value)}
          onBlur={() => {
            const trimmed = bridgePathDraft.trim();
            if (trimmed !== (config.bridgePath ?? '')) {
              void save({ bridgePath: trimmed || undefined });
            }
          }}
          className="font-mono text-2xs"
          aria-label="本机桥脚本路径"
          data-testid="external-bridge-path"
        />
      </SettingRow>

      <SettingRow
        label="访问 token"
        keywords="token 密钥 授权"
        wide
        hint={
          tokenReady
            ? '外部调用需带 Authorization: Bearer 凭证。轮换后旧 token 立即失效。'
            : '尚未生成 token，点「复制给 AI 的提示词」或下方「生成」即可创建。'
        }
      >
        <div className="flex w-full items-center gap-1.5">
          <code
            className="min-w-0 flex-1 truncate rounded-sm border border-border bg-muted/40 px-2 py-1.5 font-mono text-2xs text-muted-foreground"
            data-testid="external-token"
          >
            {tokenReady ? config.token : '—'}
          </code>
          <Button
            size="icon-sm"
            variant="outline"
            onClick={() => void copy('token')}
            disabled={!tokenReady}
            aria-label="复制 token"
            data-testid="external-copy-token"
          >
            {copied === 'token' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void rotateToken()}
            aria-label="生成新 token"
            data-testid="external-rotate-token"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {tokenReady ? '轮换' : '生成'}
          </Button>
        </div>
      </SettingRow>

      <SettingRow
        label="其他接入方式（MCP / CLI / Skills）"
        keywords="启动 命令 bridge node mcp cli skill 配置 高级"
        wide
        hint="保留传统接入方式；大多数场景直接用上方「复制给 AI 的提示词」即可，无需手工配置。"
      >
        <div className="w-full space-y-1.5">
          <div className="flex items-center gap-1.5">
            <code className="min-w-0 flex-1 truncate rounded-sm border border-border bg-muted/40 px-2 py-1.5 font-mono text-2xs text-muted-foreground">
              node {resolvedPaths.bridgePath} --ensure --token {tokenReady ? '••••' : '（需先生成）'} --port {config.port}
            </code>
            <Button
              size="icon-sm"
              variant="outline"
              disabled={!tokenReady}
              onClick={() => void copy('config')}
              aria-label="复制启动命令"
              data-testid="external-copy-command"
            >
              {copied === 'config' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </div>
          <div className="grid gap-1 sm:grid-cols-3">
            {(
              [
                ['mcp', 'MCP', 'node tools/markai-bridge.mjs --print-mcp-config'],
                ['cli', 'CLI', 'export MARKAI_TOKEN=…'],
                ['skill', 'Skills', 'node tools/install-skill.mjs'],
              ] as const
            ).map(([kind, label, preview]) => (
              <button
                key={kind}
                type="button"
                disabled={kind !== 'skill' && !tokenReady}
                onClick={() => void copyCommand(kind)}
                aria-label={`复制 ${label} 接入命令`}
                data-testid={`external-copy-${kind}`}
                className="flex min-w-0 items-center gap-1.5 rounded-sm border border-border bg-muted/30 px-2 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-40"
              >
                <span className="shrink-0 text-2xs font-medium">{label}</span>
                <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground">{preview}</code>
                {copied === kind ? (
                  <Check className="h-3 w-3 shrink-0 text-accent" />
                ) : (
                  <Copy className="h-3 w-3 shrink-0 text-muted-foreground" />
                )}
              </button>
            ))}
          </div>
          <p className="text-2xs leading-4 text-muted-foreground">
            三种传统方式与一键提示词共用同一套 token、127.0.0.1 回环桥、审计日志与删除确认闸门。
          </p>
        </div>
      </SettingRow>

      <SettingRow
        label="可调用的工具"
        keywords="工具 tools 列表 只读"
        wide
        hint={`${tools.filter((t) => t.readOnly).length} 个只读，${tools.filter((t) => !t.readOnly).length} 个写操作（其中 propose_deletions 只提议不直删）。`}
      >
        <div className="flex w-full flex-wrap gap-1">
          {tools.map((t) => (
            <span
              key={t.name}
              className={cn(
                'rounded-sm border px-1.5 py-0.5 font-mono text-2xs',
                t.readOnly
                  ? 'border-border text-muted-foreground'
                  : 'border-accent/25 bg-accent-muted text-accent',
              )}
            >
              {t.name}
            </span>
          ))}
        </div>
      </SettingRow>

      <SettingRow
        label="审计日志"
        keywords="审计 日志 audit 记录"
        wide
        hint={audit.length > 0 ? `最近 ${audit.length} 条（新的在上）。` : '还没有外部调用。'}
      >
        <div className="w-full space-y-1">
          {audit.length === 0 ? (
            <div className="rounded-sm border border-dashed border-border px-2 py-3 text-center text-2xs text-muted-foreground">
              外部调用会记录时间、来源、工具和结果。
            </div>
          ) : (
            <ul className="max-h-40 space-y-0.5 overflow-y-auto" data-testid="external-audit">
              {audit.slice(0, 40).map((entry, i) => (
                <li
                  key={`${entry.at}-${i}`}
                  className="flex items-baseline gap-2 rounded-sm px-1.5 py-1 text-2xs odd:bg-muted/30"
                >
                  <span className="shrink-0 tabular-nums text-muted-foreground">{fmtTime(entry.at)}</span>
                  <span className="shrink-0 font-mono text-muted-foreground">{entry.client}</span>
                  <span className={cn('shrink-0 font-mono', entry.ok ? 'text-accent' : 'text-destructive')}>
                    {entry.tool}
                  </span>
                  <span className="min-w-0 truncate text-muted-foreground" title={entry.summary}>
                    {entry.summary}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {audit.length > 0 && (
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void clearAudit().then(() => setAudit([]));
                }}
                aria-label="清空审计日志"
                data-testid="external-clear-audit"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空
              </Button>
            </div>
          )}
        </div>
      </SettingRow>

      <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
        <p className="text-2xs leading-4 text-muted-foreground">
          只监听 <code className="font-mono">127.0.0.1</code>，局域网和公网无法连接。删除只生成待确认提议；关闭开关后立即断开。
        </p>
      </div>
    </SettingsSection>
  );
}

/**
 * 给 UI 侧一个"手动补一条审计"的入口（例如用户在设置页测试桥）。
 * 导出而不内联，是为了让测试能直接验证日志形状。
 */
export async function recordExternalTest(client: string): Promise<void> {
  await appendAudit({ at: Date.now(), client, tool: 'ping', ok: true, summary: '连通性测试' });
}
