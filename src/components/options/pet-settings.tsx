/**
 * ── 设置页：宠物分区 ──
 *
 * 独立存放于 `markai.pet`，不与 AI 配置混写。
 * 仅提供显示开关、大小、眼珠跟随、主动提示四项基础选项；预览使用真实 `PetAvatar` 组件，
 * 静止时暂停动效，鼠标悬停时轮播真实状态。
 */
import { useEffect, useState } from 'react';
import { Cat } from 'lucide-react';
import { SettingsSection, SettingRow, ToggleRow } from '@/components/options/setting-primitives';
import { PetAvatar } from '@/components/pet/pet-avatar';
import { PET_SIZES, usePetStore, type PetSize } from '@/stores/petStore';
import type { PetState } from '@/lib/pet/mood';
import { cn } from '@/lib/utils';

const PREVIEW_STATES: PetState[] = ['idle', 'happy', 'thinking', 'working', 'worried', 'sleeping'];
const PREVIEW_INTERVAL_MS = 2_200;

export function PetSettingsSection() {
  const enabled = usePetStore((s) => s.enabled);
  const size = usePetStore((s) => s.size);
  const chatter = usePetStore((s) => s.chatter);
  const follow = usePetStore((s) => s.follow);
  const update = usePetStore((s) => s.update);

  const [previewIdx, setPreviewIdx] = useState(0);
  const [previewLive, setPreviewLive] = useState(false);

  useEffect(() => {
    void usePetStore.getState().load();
  }, []);

  useEffect(() => {
    if (!enabled || !previewLive) return;
    const timer = window.setInterval(
      () => setPreviewIdx((i) => (i + 1) % PREVIEW_STATES.length),
      PREVIEW_INTERVAL_MS,
    );
    return () => window.clearInterval(timer);
  }, [enabled, previewLive]);

  return (
    <SettingsSection
      id="pet"
      icon={Cat}
      title="宠物"
      description="宠物显示在完整页和侧边栏左下角，按真实状态切换表情。"
      keywords="宠物 精灵 pet 动画 表情 眼睛 跟随 提示"
    >
      <SettingRow
        label="预览与大小"
        keywords="预览 宠物 精灵 表情 大小 pet size"
        wide
        hint={
          enabled
            ? '悬停预览可查看不同状态表情。深浅模式自动切换配色。'
            : '宠物已隐藏，打开下方开关即可显示。'
        }
      >
        <div className="flex items-center gap-4">
          <div
            data-pet-preview="true"
            onPointerEnter={() => setPreviewLive(true)}
            onPointerLeave={() => {
              setPreviewLive(false);
              setPreviewIdx(0);
            }}
            className={cn(
              'pet-shell flex h-[88px] w-[88px] shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40',
              !enabled && 'opacity-40 grayscale',
            )}
          >
            <PetAvatar
              state={enabled ? (previewLive ? PREVIEW_STATES[previewIdx] ?? 'idle' : 'idle') : 'sleeping'}
              size={64}
              follow={false}
              decorative
            />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="宠物大小">
              {PET_SIZES.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  onClick={() => void update({ size: candidate as PetSize })}
                  className={cn(
                    'rounded-sm border px-2.5 py-1 text-2xs transition-colors',
                    size === candidate
                      ? 'border-accent/40 bg-accent-muted font-medium text-accent'
                      : 'border-border bg-card text-muted-foreground hover:border-input hover:text-foreground',
                  )}
                  aria-pressed={size === candidate}
                >
                  {candidate === 48 ? '小' : candidate === 56 ? '中' : '大'}
                  <span className="ml-1 tabular-nums opacity-70">{candidate}</span>
                </button>
              ))}
            </div>
            <p className="text-2xs text-muted-foreground">
              状态由输入、思考、工具执行、待删确认和出错驱动。
            </p>
          </div>
        </div>
      </SettingRow>

      <ToggleRow
        label="显示宠物"
        keywords="显示 宠物 开关 pet enable"
        checked={enabled}
        onCheckedChange={(v) => void update({ enabled: v })}
        hint={enabled ? '显示在书签列表左下角。' : '已隐藏，不影响聊天与整理功能。'}
      />
      <ToggleRow
        label="眼珠跟随指针"
        keywords="跟随 指针 眼睛 follow cursor"
        checked={follow}
        disabled={!enabled}
        onCheckedChange={(v) => void update({ follow: v })}
        hint="关闭后不监听指针移动。"
        nested
      />
      <ToggleRow
        label="主动提示"
        keywords="提示 说话 气泡 chatter speak"
        checked={chatter}
        disabled={!enabled}
        onCheckedChange={(v) => void update({ chatter: v })}
        hint="基于重复链接、空文件夹等统计给出短提示；至少间隔 90 秒，同一项 30 分钟内不重复。"
        nested
      />
    </SettingsSection>
  );
}
