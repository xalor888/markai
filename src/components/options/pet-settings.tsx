/**
 * ── 设置页：宠物分区 ──
 *
 * 为什么单独一个文件：设置页主体（config-form）已经一千三百多行，
 * 而宠物设置**不写在 `markai.config` 里**（见 petStore 文件头），
 * 留在那边会让人误以为它属于 AI 配置，改配置时被顺手清掉。
 *
 * 预览用的是真实组件（`PetAvatar`），不是另画一张示意图：
 * 用户调大小、切主题时看到的就是页面里那一只，不存在"设置页好看、实际不一样"。
 */
import { useEffect, useState } from 'react';
import { Cat, Wand2 } from 'lucide-react';
import { SettingsSection, SettingRow, ToggleRow } from '@/components/options/setting-primitives';
import { PetAvatar } from '@/components/pet/pet-avatar';
import { PET_SIZES, usePetStore, type PetSize } from '@/stores/petStore';
import { openPetStudio } from '@/stores/petStudioStore';
import type { PetState } from '@/lib/pet/mood';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * 预览用的心情轮播：让用户一眼看到"它会变脸"，而不是一个静止图标。
 *
 * 但它只在**鼠标进入预览区**时才跑：旧版打开设置页就每 2.2 秒换一次表情，
 * 每次换表情都要启动一个 SVG 弹簧 ticker 逐帧重绘——用户只是来看一眼设置，
 * 页面却一直在后台烧 CPU。现在静止时停在 idle，hover 才轮播，离开立刻停。
 */
const PREVIEW_STATES: PetState[] = ['idle', 'happy', 'thinking', 'working', 'worried', 'sleeping'];
const PREVIEW_INTERVAL_MS = 2_200;

export function PetSettingsSection() {
  const enabled = usePetStore((s) => s.enabled);
  const size = usePetStore((s) => s.size);
  const chatter = usePetStore((s) => s.chatter);
  const follow = usePetStore((s) => s.follow);
  const design = usePetStore((s) => s.design);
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
      description="宠物显示在完整页和侧边栏角落，会随状态换表情。"
      keywords="宠物 精灵 pet 动画 表情 眼睛 跟随 碎碎念 陪伴"
    >
      <SettingRow
        label="预览"
        keywords="预览 宠物 精灵 表情 pet"
        wide
        hint={
          enabled
            ? '实际使用中由输入、回复、工具调用和待删确认切换。'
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
              'pet-shell flex h-[92px] w-[92px] shrink-0 items-center justify-center rounded-xl border border-border bg-muted/40',
              !enabled && 'opacity-40 grayscale',
            )}
          >
            <PetAvatar
              state={enabled ? (previewLive ? PREVIEW_STATES[previewIdx] ?? 'idle' : 'idle') : 'sleeping'}
              size={64}
              follow={false}
              decorative
              design={design}
            />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {PET_SIZES.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  onClick={() => void update({ size: candidate as PetSize })}
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-2xs transition-colors',
                    size === candidate
                      ? 'border-accent/40 bg-accent-muted text-accent'
                      : 'border-border bg-card text-muted-foreground hover:border-input hover:text-foreground',
                  )}
                  aria-pressed={size === candidate}
                >
                  {candidate === 48 ? '小' : candidate === 56 ? '中' : '大'}
                  <span className="ml-1 tabular-nums opacity-70">{candidate}</span>
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-2xs text-muted-foreground">
                {design.name} · {design.catchphrase ? `「${design.catchphrase}」` : '默认台词'}
              </span>
              <Button
                size="sm"
                variant="outline"
                onClick={openPetStudio}
                aria-label="打开宠物工作室"
                data-testid="pet-settings-studio"
              >
                <Wand2 className="h-3.5 w-3.5" />
                制作宠物
              </Button>
            </div>
          </div>
        </div>
      </SettingRow>

      <ToggleRow
        label="显示宠物"
        keywords="显示 宠物 开关 pet enable"
        checked={enabled}
        onCheckedChange={(v) => void update({ enabled: v })}
        hint={enabled ? '显示在中栏左下角。' : '已隐藏，聊天建议不受影响。'}
      />
      <ToggleRow
        label="眼珠跟随指针"
        keywords="跟随 指针 眼睛 follow cursor"
        checked={follow}
        disabled={!enabled}
        onCheckedChange={(v) => void update({ follow: v })}
        hint={'关闭后减少持续重绘。'}
        nested
      />
      <ToggleRow
        label="主动碎碎念"
        keywords="碎碎念 说话 提示 chatter speak"
        checked={chatter}
        disabled={!enabled}
        onCheckedChange={(v) => void update({ chatter: v })}
        hint="至少间隔 90 秒，同一件事 30 分钟内不重复。"
        nested
      />
    </SettingsSection>
  );
}
