/**
 * 设置页「搜索」分区。
 *
 * 如实区分两条检索路径，绝不把「特征哈希关键词扩展」包装成「语义搜索」：
 *  · 本地关键词扩展（默认离线）：384 维特征哈希 + 同义词表，毫秒级、零网络，但不理解语义；
 *  · 远端语义搜索（可选开启）：调用 OpenAI 兼容 `/embeddings` 服务（如 text-embedding-3-large /
 *    embedding-3 / bge-m3 或自定义模型），真正理解语义；异常/超时自动降级到本地关键词扩展。
 */
import { useEffect, useState } from 'react';
import { Check, Cloud, Cpu, Database, RefreshCw, Search, X } from 'lucide-react';
import {
  cancelSemanticBuild,
  getSemanticStatus,
  rebuildSemanticIndex,
  subscribeSemanticStatus,
  type SemanticStatus,
} from '@/lib/search/semantic/register';
import {
  readSemanticSettings,
  writeSemanticSettings,
  normalizeSemanticSettings,
  SEMANTIC_SETTINGS_KEY,
  type SemanticSettings,
} from '@/lib/search/semantic/settings';
import {
  DEFAULT_REMOTE_EMBED_MODEL,
  defaultRemoteEmbedModelForProvider,
  recommendedEmbedModelsForProvider,
  validateEmbedDimensions,
  validateEmbedModelName,
} from '@/lib/search/semantic/remote-embed';
import { resolveConfig } from '@/lib/providers';
import type { AIConfig } from '@/lib/ai/types';
import { SettingRow, SettingsSection, ToggleRow } from '@/components/options/setting-primitives';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KiB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

function formatTime(ms: number): string {
  if (!ms) return '尚未建立';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '未知';
  }
}

function modelLabel(model: string): string {
  if (model.startsWith('remote:')) return `远端语义 · ${model.slice('remote:'.length)}`;
  return `本地关键词扩展 · ${model}`;
}

export function SearchSettingsSection() {
  const [status, setStatus] = useState<SemanticStatus>(() => getSemanticStatus());
  const [settings, setSettings] = useState<SemanticSettings>({
    remoteEmbed: false,
    remoteModel: '',
    remoteBaseUrl: '',
  });
  const [modelDraft, setModelDraft] = useState('');
  const [dimDraft, setDimDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [providerId, setProviderId] = useState<string>('deepseek');
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  useEffect(() => subscribeSemanticStatus(setStatus), []);

  useEffect(() => {
    void readSemanticSettings().then((loaded) => {
      setSettings(loaded);
      setModelDraft(loaded.remoteModel);
      setDimDraft(loaded.remoteDimensions ? String(loaded.remoteDimensions) : '');
      setBaseUrlDraft(loaded.remoteBaseUrl);
      setSettingsLoaded(true);
    });
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      void chrome.storage.local.get('markai.config').then((data) => {
        const ai = resolveConfig((data['markai.config'] as Partial<AIConfig> | undefined) ?? null);
        setProviderId(ai.providerId);
      });
    }
  }, []);

  // 远端 401/403 会由装配层把开关写回 false；服务商变更也同步更新默认推荐模型
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
    const onChanged = (
      changes: { [key: string]: chrome.storage.StorageChange },
      area: chrome.storage.AreaName,
    ) => {
      if (area !== 'local') return;
      if (changes[SEMANTIC_SETTINGS_KEY]) {
        const next = normalizeSemanticSettings(
          changes[SEMANTIC_SETTINGS_KEY].newValue as Partial<SemanticSettings> | undefined,
        );
        setSettings(next);
        setModelDraft(next.remoteModel);
        setDimDraft(next.remoteDimensions ? String(next.remoteDimensions) : '');
        setBaseUrlDraft(next.remoteBaseUrl);
      }
      if (changes['markai.config']) {
        const ai = resolveConfig(
          (changes['markai.config'].newValue as Partial<AIConfig> | undefined) ?? null,
        );
        setProviderId(ai.providerId);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  const progressPercent = Math.round(Math.max(0, Math.min(1, status.progress)) * 100);
  const providerDefaultModel = defaultRemoteEmbedModelForProvider(providerId);
  const recommendedModels = recommendedEmbedModelsForProvider(providerId);

  const modelCheck = validateEmbedModelName(modelDraft);
  const dimCheck = validateEmbedDimensions(dimDraft);
  const isRemoteActive = status.mode === 'remote-semantic';

  const hasDraftChanges =
    modelDraft.trim() !== settings.remoteModel ||
    (dimDraft.trim() ? Number(dimDraft.trim()) : undefined) !== settings.remoteDimensions ||
    baseUrlDraft.trim() !== settings.remoteBaseUrl;

  const canSaveDraft = modelCheck.ok && dimCheck.ok && hasDraftChanges;

  const applyRemoteConfig = async () => {
    if (!modelCheck.ok || !dimCheck.ok) return;
    const next = await writeSemanticSettings({
      remoteModel: modelCheck.model,
      remoteDimensions: dimCheck.dimensions,
      remoteBaseUrl: baseUrlDraft.trim(),
    });
    setSettings(next);
    setModelDraft(next.remoteModel);
    setDimDraft(next.remoteDimensions ? String(next.remoteDimensions) : '');
    setBaseUrlDraft(next.remoteBaseUrl);
  };

  return (
    <SettingsSection
      id="search"
      icon={Search}
      title="搜索"
      description="本地默认只做「关键词扩展」（离线特征哈希 + 同义词表，不理解语义）；真正的语义搜索需开启下方「远端语义搜索（Embedding 服务）」。"
      keywords="搜索 search 语义 向量 索引 embedding 关键词扩展 混合检索 远端"
    >
      <SettingRow
        label="模式对比"
        keywords="本地 关键词扩展 远端 语义搜索 区别 对比"
        wide
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="search-mode-compare">
          <div
            className={cn(
              'rounded-lg border px-3 py-2 text-2xs leading-relaxed',
              !isRemoteActive
                ? 'border-accent/50 bg-accent/5 text-foreground'
                : 'border-border/60 bg-muted/20 text-muted-foreground',
            )}
          >
            <div className="mb-1 flex items-center gap-1.5 font-medium text-foreground">
              <Cpu className="h-3.5 w-3.5 text-accent" />
              <span>本地关键词扩展</span>
              {!isRemoteActive && (
                <span className="ml-auto rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                  当前生效
                </span>
              )}
            </div>
            <p className="text-muted-foreground">
              384 维特征哈希 + 内置同义词表。完全离线、毫秒级响应、不外发数据，但<strong>不理解语义</strong>，仅覆盖字面与常见同义词。
            </p>
          </div>
          <div
            className={cn(
              'rounded-lg border px-3 py-2 text-2xs leading-relaxed',
              isRemoteActive
                ? 'border-accent/50 bg-accent/5 text-foreground'
                : 'border-border/60 bg-muted/20 text-muted-foreground',
            )}
          >
            <div className="mb-1 flex items-center gap-1.5 font-medium text-foreground">
              <Cloud className="h-3.5 w-3.5 text-accent" />
              <span>远端语义搜索（Embedding）</span>
              {isRemoteActive && (
                <span className="ml-auto rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                  当前生效
                </span>
              )}
            </div>
            <p className="text-muted-foreground">
              需要远端 <code>/embeddings</code> 服务（如 OpenAI <code>{DEFAULT_REMOTE_EMBED_MODEL}</code>、Ollama <code>bge-m3</code>）。真正理解意图与跨词同义；超时或失败时自动降级回本地关键词扩展。
            </p>
          </div>
        </div>
      </SettingRow>

      <SettingRow
        label="索引状态"
        keywords="索引 状态 条数 占用 更新 重建 rebuild 维度 指纹"
        wide
        hint={
          status.building
            ? `正在建立索引：${progressPercent}%`
            : status.ready
              ? `覆盖 ${status.count} 条书签 · ${formatBytes(status.bytes)} · 更新于 ${formatTime(status.updatedAt)}`
              : status.note ?? '索引尚未建立，搜索仍可用（关键词兜底）。'
        }
        action={
          <div className="flex items-center gap-1.5">
            {status.building && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => cancelSemanticBuild()}
                aria-label="取消建立索引"
                data-testid="search-cancel-build"
              >
                <X className="h-3 w-3" />
                取消
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={status.building}
              onClick={() => void rebuildSemanticIndex()}
              aria-label="重建搜索索引"
              data-testid="search-rebuild"
            >
              <RefreshCw className="h-3 w-3" />
              重建索引
            </Button>
          </div>
        }
      >
        <div className="space-y-2">
          {status.building && (
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label="索引建立进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
              data-testid="search-progress"
            >
              <div className="h-full bg-accent transition-[width]" style={{ width: `${progressPercent}%` }} />
            </div>
          )}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-2xs text-muted-foreground sm:grid-cols-5">
            <div>
              <dt className="text-muted-foreground/70">书签条数</dt>
              <dd className="tabular-nums text-foreground" data-testid="search-index-count">
                {status.count}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground/70">占用</dt>
              <dd className="tabular-nums text-foreground">{formatBytes(status.bytes)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground/70">维度</dt>
              <dd className="tabular-nums text-foreground" data-testid="search-index-dim">
                {status.dim > 0 ? `${status.dim} 维` : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground/70">最后更新</dt>
              <dd className="text-foreground">{formatTime(status.updatedAt)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground/70">检索实现</dt>
              <dd className="truncate text-foreground" title={status.model} data-testid="search-index-model">
                {modelLabel(status.model)}
              </dd>
            </div>
          </dl>
          {status.note && !status.building && (
            <p className="text-2xs text-muted-foreground" data-testid="search-index-note">
              {status.note}
            </p>
          )}
        </div>
      </SettingRow>

      {status.degradedCount > 0 && (
        <SettingRow
          label="容量降级"
          keywords="降级 容量 预算 配额 degraded"
          wide
          hint="索引上限 8 MiB。超出后按最近使用、最近收藏保留向量，其余只参与关键词搜索。"
        >
          <p className="flex items-start gap-2 text-2xs text-muted-foreground" data-testid="search-degraded">
            <Database className="mt-0.5 h-3 w-3 shrink-0" />
            {status.degradedCount} 条已降级为仅关键词，仍可搜到，只是不参与向量排序。
          </p>
        </SettingRow>
      )}

      <ToggleRow
        label="开启远端语义搜索（需要远端 Embedding 服务）"
        keywords="远端 语义 向量 embedding OpenAI Ollama API 隐私"
        checked={settings.remoteEmbed}
        disabled={!settingsLoaded}
        testId="search-remote-toggle"
        onCheckedChange={(checked) => {
          setSettings((prev) => ({ ...prev, remoteEmbed: checked }));
          void writeSemanticSettings({ remoteEmbed: checked })
            .then((next) => setSettings(next))
            .catch(() => setSettings((prev) => ({ ...prev, remoteEmbed: !checked })));
        }}
        hint={
          settings.remoteEmbed
            ? '书签标题、分类路径与 URL 会发往配置的 /embeddings 端点以生成语义向量；切换模型或维度会自动重建整库索引。'
            : '关闭时仅运行「本地关键词扩展」（不外发书签内容，不具备真正的语义理解能力）。'
        }
      />

      {settings.remoteEmbed && (
        <>
          <SettingRow
            label="Embedding 模型"
            keywords={`embedding model 模型 ${DEFAULT_REMOTE_EMBED_MODEL} bge-m3 自定义`}
            wide
            hint={`留空则按当前 AI 服务商默认使用「${providerDefaultModel}」；也可填任意 OpenAI 兼容端点的自定义模型名。切换模型会自动整库重建。`}
            action={
              <Button
                size="sm"
                variant="secondary"
                disabled={!canSaveDraft || status.building}
                onClick={() => void applyRemoteConfig()}
                data-testid="search-remote-apply"
              >
                <Check className="h-3 w-3" />
                应用并重建
              </Button>
            }
          >
            <div className="space-y-2">
              <Input
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value)}
                placeholder={`默认：${providerDefaultModel}`}
                aria-label="Embedding 模型名"
                data-testid="search-remote-model"
              />
              {!modelCheck.ok && (
                <p className="text-2xs text-destructive" data-testid="search-remote-model-error">
                  {modelCheck.reason}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-2xs text-muted-foreground">推荐模型：</span>
                {recommendedModels.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    onClick={() => setModelDraft(candidate)}
                    className={cn(
                      'rounded-md border px-2 py-0.5 text-2xs transition-colors',
                      (modelDraft.trim() || providerDefaultModel) === candidate
                        ? 'border-accent/60 bg-accent/10 text-accent'
                        : 'border-border/60 bg-muted/30 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {candidate}
                  </button>
                ))}
              </div>
            </div>
          </SettingRow>

          <SettingRow
            label="向量维度（可选）"
            keywords="维度 dimensions 1024 1536 3072"
            hint={`留空使用模型原生维度；若模型支持自定义输出维度（如 ${DEFAULT_REMOTE_EMBED_MODEL}），可填整数（1–8192）。`}
          >
            <div className="space-y-1">
              <Input
                inputMode="numeric"
                value={dimDraft}
                onChange={(e) => setDimDraft(e.target.value)}
                placeholder="默认（模型原生维度）"
                aria-label="向量维度"
                data-testid="search-remote-dimensions"
              />
              {!dimCheck.ok && (
                <p className="text-2xs text-destructive" data-testid="search-remote-dim-error">
                  {dimCheck.reason}
                </p>
              )}
            </div>
          </SettingRow>

          <SettingRow
            label="自定义 Embedding 地址（可选）"
            keywords="base url endpoint 地址 代理 ollama"
            hint="留空则复用「AI 服务」的 Base URL。若对话模型不支持 /embeddings（如部分纯聊天服务），可单独填 OpenAI 或本机 Ollama 地址（http://localhost:11434/v1）。"
          >
            <Input
              value={baseUrlDraft}
              onChange={(e) => setBaseUrlDraft(e.target.value)}
              placeholder="留空则复用「AI 服务」Base URL"
              aria-label="自定义 Embedding Base URL"
              data-testid="search-remote-base-url"
            />
          </SettingRow>
        </>
      )}
    </SettingsSection>
  );
}
