/**
 * ── 书签精灵几何定义（内联 SVG，零图片资源） ──
 *
 * 100×100 viewBox，实时组件与静态表情总览图共用同一份坐标与配色表。
 * 身体采用圆润书签轮廓（底缘带轻微书签折角暗示），深色本体 + 高对比白眼，
 * 浅色模式靠投影分离，深色模式靠细描边分离。
 */
import type { MouthShape } from './mood';

export const PET_VIEWBOX = 100;

/** 圆润书签形身体路径（闭合） */
export const PET_BODY_PATH =
  'M 50 14 C 71 14 82 21 84 36 C 85.5 47 85.5 60 83 74 C 81.5 82 76 86 68 85.5 L 54 81.5 Q 50 80.2 46 81.5 L 32 85.5 C 24 86 18.5 82 17 74 C 14.5 60 14.5 47 16 36 C 18 21 29 14 50 14 Z';

export const PET_EYES = {
  left: { x: 36, y: 45 },
  right: { x: 64, y: 45 },
  rx: 10.6,
  ry: 12,
  pupil: 5.8,
  catch: 1.9,
  catchOffset: { x: -2.2, y: -2.8 },
} as const;

export const PET_BROWS = {
  left: { x: 36, y: 27.5 },
  right: { x: 64, y: 27.5 },
  halfWidth: 6.8,
  arch: 1.5,
  width: 2.3,
} as const;

export const PET_MOUTHS: Record<MouthShape, string> = {
  smile: 'M 44.5 65.5 Q 50 69.8 55.5 65.5',
  grin: 'M 43.5 64.8 Q 50 73 56.5 64.8 Q 50 67.2 43.5 64.8 Z',
  flat: 'M 45.5 66.8 L 54.5 66.8',
  wavy: 'M 44 66.8 Q 47 64.4 50 66.8 Q 53 69.2 56 66.8',
  frown: 'M 44.2 69 Q 50 64.2 55.8 69',
  sleep: 'M 46.5 66.4 Q 50 64.4 53.5 66.4',
};

export function closedEyeArc(cx: number, cy: number): string {
  return `M ${cx - 7.5} ${cy} Q ${cx} ${cy + 4.2} ${cx + 7.5} ${cy}`;
}

export const PET_SHADOW = { cx: 50, cy: 92, rx: 24, ry: 4 } as const;
export const PET_SHEEN = { cx: 34, cy: 23.5, rx: 14, ry: 6.5, rotate: -14 } as const;

export const PET_FX = {
  sparkles: [
    { x: 17, y: 21 },
    { x: 83, y: 18 },
    { x: 87, y: 48 },
  ],
  zzz: [
    { x: 78, y: 25, s: 8.5 },
    { x: 86, y: 15, s: 6 },
    { x: 92, y: 8, s: 4 },
  ],
  sweat: 'M 87 20 C 83.6 25.4 82 28.2 82 31 A 5 5 0 0 0 92 31 C 92 28.2 90.4 25.4 87 20 Z',
  bang: {
    rect: { x: 80, y: 7, w: 4.4, h: 11.5, rx: 2.2 },
    dot: { cx: 82.2, cy: 23, r: 2 },
  },
  dots: [
    { x: 40, y: 10 },
    { x: 50, y: 8 },
    { x: 60, y: 10 },
  ],
  ring: { cx: 50, cy: 50, r: 43 },
} as const;

export interface PetPalette {
  bodyTop: string;
  bodyBottom: string;
  rim: string;
  sheen: string;
  eye: string;
  pupil: string;
  catch: string;
  mouth: string;
  brow: string;
  fx: string;
  alert: string;
  ring: string;
  shadow: string;
}

export const PET_PALETTES: Record<'light' | 'dark', PetPalette> = {
  light: {
    bodyTop: '#161b26',
    bodyBottom: '#2b3446',
    rim: 'rgb(255 255 255 / 0.12)',
    sheen: 'rgb(255 255 255 / 0.08)',
    eye: '#fbfcfe',
    pupil: '#0c1018',
    catch: '#ffffff',
    mouth: '#fbfcfe',
    brow: '#fbfcfe',
    fx: '#4f46e5',
    alert: '#b42318',
    ring: 'rgb(79 70 229 / 0.42)',
    shadow: 'rgb(16 24 40 / 0.14)',
  },
  dark: {
    bodyTop: '#1d2433',
    bodyBottom: '#323e54',
    rim: 'rgb(255 255 255 / 0.18)',
    sheen: 'rgb(255 255 255 / 0.10)',
    eye: '#f7f9fd',
    pupil: '#080b11',
    catch: '#ffffff',
    mouth: '#f7f9fd',
    brow: '#f7f9fd',
    fx: '#818cf8',
    alert: '#f97066',
    ring: 'rgb(129 140 248 / 0.45)',
    shadow: 'rgb(0 0 0 / 0.5)',
  },
};
