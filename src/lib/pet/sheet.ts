/**
 * ── 静态 SVG 渲染器（用于文档与表情总览图） ──
 *
 * 与实时组件 `PetAvatar` 共用 `geometry.ts` 与 `mood.ts`，保证文档配图与产品一致。
 */
import {
  PET_BODY_PATH,
  PET_BROWS,
  PET_EYES,
  PET_FX,
  PET_MOUTHS,
  PET_PALETTES,
  PET_SHADOW,
  PET_SHEEN,
  PET_VIEWBOX,
  closedEyeArc,
  type PetPalette,
} from './geometry';
import { EXPRESSIONS, expressionOf, type PetState } from './mood';

export { PET_PALETTES };

function fxMarkup(fx: string, p: PetPalette): string {
  switch (fx) {
    case 'sparkle':
      return PET_FX.sparkles
        .map(
          ({ x, y }) =>
            `<path d="M ${x} ${y - 4} Q ${x} ${y} ${x + 4} ${y} Q ${x} ${y} ${x} ${y + 4} Q ${x} ${y} ${x - 4} ${y} Q ${x} ${y} ${x} ${y - 4} Z" fill="${p.fx}" opacity="0.9"/>`,
        )
        .join('');
    case 'sweat':
      return `<path d="${PET_FX.sweat}" fill="${p.fx}" opacity="0.9"/>`;
    case 'zzz':
      return PET_FX.zzz
        .map(
          ({ x, y, s }) =>
            `<path d="M ${x} ${y} H ${x + s} L ${x} ${y + s} H ${x + s}" fill="none" stroke="${p.fx}" stroke-width="2" stroke-linecap="round" opacity="${
              s >= 8 ? 0.9 : s >= 6 ? 0.7 : 0.5
            }"/>`,
        )
        .join('');
    case 'ring':
      return `<circle cx="${PET_FX.ring.cx}" cy="${PET_FX.ring.cy}" r="${PET_FX.ring.r}" fill="none" stroke="${p.ring}" stroke-width="1.8" stroke-dasharray="5 9"/>`;
    case 'bang': {
      const b = PET_FX.bang;
      return `<rect x="${b.rect.x}" y="${b.rect.y}" width="${b.rect.w}" height="${b.rect.h}" rx="${b.rect.rx}" fill="${p.alert}"/><circle cx="${b.dot.cx}" cy="${b.dot.cy}" r="${b.dot.r}" fill="${p.alert}"/>`;
    }
    case 'dots':
      return PET_FX.dots
        .map(({ x, y }, i) => `<circle cx="${x}" cy="${y}" r="2.3" fill="${p.fx}" opacity="${0.9 - i * 0.22}"/>`)
        .join('');
    default:
      return '';
  }
}

export function renderPetSvg(
  state: PetState,
  size: number,
  palette: PetPalette = PET_PALETTES.light,
  uid: string = state,
): string {
  const e = expressionOf(state);
  const grad = `g-${uid}`;
  const lid = Math.max(0, Math.min(1, e.lidOpen));
  const cover = 2 * PET_EYES.ry * (1 - lid);
  const arcOpacity = lid <= 0.15 ? 1 : 0;

  const eye = (c: { x: number; y: number }, clip: string) => `
      <g>
        <g clip-path="url(#${clip})">
          <ellipse cx="${c.x}" cy="${c.y}" rx="${PET_EYES.rx}" ry="${PET_EYES.ry}" fill="${palette.eye}"/>
          <g transform="translate(${e.gazeX} ${e.gazeY})">
            <circle cx="${c.x}" cy="${c.y}" r="${PET_EYES.pupil * e.pupilScale}" fill="${palette.pupil}"/>
            <circle cx="${c.x + PET_EYES.catchOffset.x}" cy="${c.y + PET_EYES.catchOffset.y}" r="${PET_EYES.catch}" fill="${palette.catch}"/>
          </g>
          <rect x="${c.x - PET_EYES.rx}" y="${c.y - PET_EYES.ry}" width="${PET_EYES.rx * 2}" height="${cover.toFixed(2)}" fill="url(#${grad})"/>
        </g>
        <path d="${closedEyeArc(c.x, c.y)}" fill="none" stroke="${palette.mouth}" stroke-width="2.5" stroke-linecap="round" opacity="${arcOpacity}"/>
      </g>`;

  const brow = (b: { x: number; y: number }, inner: number, sign: number) =>
    `<path d="M ${b.x - PET_BROWS.halfWidth} ${b.y} Q ${b.x} ${b.y - PET_BROWS.arch * 2} ${b.x + PET_BROWS.halfWidth} ${b.y}" fill="none" stroke="${palette.brow}" stroke-width="${PET_BROWS.width}" stroke-linecap="round" opacity="${e.browAlpha}" transform="rotate(${(sign * e.browTilt).toFixed(2)} ${inner} ${b.y})"/>`;

  const mouth = PET_MOUTHS[e.mouth];
  const filled = e.mouth === 'grin';

  return `<svg viewBox="0 0 ${PET_VIEWBOX} ${PET_VIEWBOX}" width="${size}" height="${size}" role="img" aria-label="书签精灵：${e.aria}" data-pet-state="${state}">
  <defs>
    <linearGradient id="${grad}" gradientUnits="userSpaceOnUse" x1="30" y1="8" x2="62" y2="88">
      <stop offset="0" stop-color="${palette.bodyTop}"/>
      <stop offset="1" stop-color="${palette.bodyBottom}"/>
    </linearGradient>
    <clipPath id="c-l-${uid}"><ellipse cx="${PET_EYES.left.x}" cy="${PET_EYES.left.y}" rx="${PET_EYES.rx}" ry="${PET_EYES.ry}"/></clipPath>
    <clipPath id="c-r-${uid}"><ellipse cx="${PET_EYES.right.x}" cy="${PET_EYES.right.y}" rx="${PET_EYES.rx}" ry="${PET_EYES.ry}"/></clipPath>
  </defs>
  <ellipse cx="${PET_SHADOW.cx}" cy="${PET_SHADOW.cy}" rx="${PET_SHADOW.rx}" ry="${PET_SHADOW.ry}" fill="${palette.shadow}"/>
  <g transform="translate(50 51) rotate(${e.tilt}) translate(-50 -51)">
    <path d="${PET_BODY_PATH}" fill="url(#${grad})"/>
    <path d="${PET_BODY_PATH}" fill="none" stroke="${palette.rim}" stroke-width="1"/>
    <ellipse cx="${PET_SHEEN.cx}" cy="${PET_SHEEN.cy}" rx="${PET_SHEEN.rx}" ry="${PET_SHEEN.ry}" fill="${palette.sheen}" transform="rotate(${PET_SHEEN.rotate} ${PET_SHEEN.cx} ${PET_SHEEN.cy})"/>
    ${eye(PET_EYES.left, `c-l-${uid}`)}
    ${eye(PET_EYES.right, `c-r-${uid}`)}
    ${brow(PET_BROWS.left, PET_BROWS.left.x + PET_BROWS.halfWidth, -1)}
    ${brow(PET_BROWS.right, PET_BROWS.right.x - PET_BROWS.halfWidth, 1)}
    <path d="${mouth}" fill="${filled ? palette.mouth : 'none'}" stroke="${palette.mouth}" stroke-width="${filled ? 1.6 : 2.8}" stroke-linecap="round" stroke-linejoin="round"/>
    ${fxMarkup(e.fx, palette)}
  </g>
</svg>`;
}

export function renderPetSheet(options?: { dark?: boolean; cell?: number }): string {
  const cell = options?.cell ?? 148;
  const dark = options?.dark ?? false;
  const palette = PET_PALETTES[dark ? 'dark' : 'light'];
  const bg = dark ? '#0d1016' : '#ffffff';
  const card = dark ? '#141922' : '#f6f7f9';
  const border = dark ? '#252d3a' : '#e2e6ed';
  const ink = dark ? '#e5eaf0' : '#101828';
  const muted = dark ? '#99a4b4' : '#424b57';
  const states = Object.keys(EXPRESSIONS) as PetState[];

  const cells = states
    .map(
      (state) => `
      <figure class="cell">
        <div class="art">${renderPetSvg(state, cell, palette, `s-${state}`)}</div>
        <figcaption>
          <strong>${state}</strong>
          <span>${EXPRESSIONS[state].aria}</span>
        </figcaption>
      </figure>`,
    )
    .join('');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>MarkAI 书签精灵 · 状态表情</title>
<style>
  :root { color-scheme: ${dark ? 'dark' : 'light'}; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: ${bg}; color: ${ink}; font-family: -apple-system, "PingFang SC", system-ui, sans-serif; padding: 32px 36px; }
  h1 { font-size: 20px; letter-spacing: -0.01em; }
  h1 span { color: ${muted}; font-weight: 400; font-size: 13px; margin-left: 10px; }
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 14px; margin-top: 20px; }
  .cell { background: ${card}; border: 1px solid ${border}; border-radius: 10px; padding: 12px 8px 10px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
  .art { width: ${cell}px; height: ${cell}px; display: flex; align-items: center; justify-content: center; }
  figcaption { text-align: center; display: flex; flex-direction: column; gap: 2px; }
  figcaption strong { font-size: 11px; font-weight: 600; }
  figcaption span { font-size: 10px; color: ${muted}; line-height: 1.35; }
  .foot { margin-top: 16px; font-size: 11px; color: ${muted}; }
</style></head>
<body>
  <h1>MarkAI 书签精灵<span>${states.length} 种真实状态 · 内联 SVG · 零图片资源</span></h1>
  <div class="grid">${cells}</div>
  <p class="foot">表情由应用真实状态驱动，无待机循环动画，深浅主题自动切换配色。</p>
</body></html>`;
}
