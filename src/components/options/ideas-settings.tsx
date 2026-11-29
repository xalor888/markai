/**
 * 设置页「点子」分区。
 *
 * 这里只放**用户能改变行为**的两件事：点子从哪来、冷却表占了多少。
 * 没有"主动程度"滑块：规则点子是本地确定性扫描，不需要调参；
 * 模型增强的开关已经由「AI 服务」那一节统一管，重复放一个只会让人以为有两套。
 */
import { useCallback, useEffect, useState } from 'react';
import { Lightbulb, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SettingRow, SettingsSection } from '@/components/options/setting-primitives';
import { useConfigStore } from '@/stores/configStore';
import { clearSeenIdeas, readSeenCount } from '@/lib/ideas/register';
import { IDEA_COOLDOWN_MS } from '@/lib/ideas/rules';

const COOLDOWN_DAYS = Math.round(IDEA_COOLDOWN_MS / (24 * 60 * 60 * 1000));

export function IdeasSettingsSection() {
  const config = useConfigStore((s) => s.config);
  const [seenCount, setSeenCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const aiReady = Boolean(config?.apiKey && config?.baseUrl && config?.model);

  const reload = useCallback(() => {
    void readSeenCount().then(setSeenCount);
  }, []);

  useEffect(reload, [reload]);

  const reset = async () => {
    setBusy(true);
    try {
      await clearSeenIdeas();
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      id="ideas"
      icon={Lightbulb}
      title="点子"
      description="根据书签库给出可执行的建议。规则始终可用，模型只做补充。"
      keywords="点子 建议 主动 idea suggestion 冷却 忽略"
    >
      <SettingRow
        label="点子来源"
        keywords="来源 规则 模型 AI 增强"
        hint={
          aiReady
            ? '规则先出结果，模型最多再补 3 条；模型失败时只少这几条，面板照常显示。'
            : '只用本地规则：老旧、重复、空文件夹、散落、断链、未分类。配好 AI 服务后会补充模型建议。'
        }
        action={
          <span
            className="rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
            data-testid="ideas-source"
          >
            {aiReady ? '规则 + 模型' : '仅规则'}
          </span>
        }
      >
        <p className="text-2xs leading-4 text-muted-foreground">
          每条都带统计和样本书签，点开可核对。「开始」会把指令填进 Agent 输入框。
        </p>
      </SettingRow>

      <SettingRow
        label="冷却表"
        keywords="冷却 忽略 已处理 重置 reset"
        hint={`忽略或开始过的点子 ${COOLDOWN_DAYS} 天内不再出现。清空后会重新显示。`}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={busy || seenCount === 0}
            onClick={() => void reset()}
            aria-label="清空点子冷却表"
            data-testid="ideas-reset-cooldown"
          >
            <RotateCcw className="h-3 w-3" />
            清空
          </Button>
        }
      >
        <p className="text-2xs text-muted-foreground" data-testid="ideas-seen-count">
          {seenCount === null ? '正在读取…' : seenCount === 0 ? '暂无。' : `${seenCount} 条在冷却期内。`}
        </p>
      </SettingRow>

      <SettingRow
        label="删除确认"
        keywords="删除 安全 确认 闸门"
        hint="点子和简单清理只生成指令或方案，删除仍由你在「待删清单」确认。"
      >
        <p className="text-2xs text-muted-foreground">
          这里没有自动删除开关。点子只填指令，清理只生成待确认方案。
        </p>
      </SettingRow>
    </SettingsSection>
  );
}
