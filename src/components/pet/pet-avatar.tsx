/**
 * ── 书签精灵本体（内联 SVG，零图片资源，深浅色自动适配） ──
 *
 * 设计约束：
 *  · 零内部状态：表情变化由 props 驱动，指针跟随通过单 rAF 直接写瞳孔 ref；
 *  · 无待机循环动画：待机与静止状态主线程 0 帧、合成器 0 无限动画；
 *  · 动效仅在状态切换（180ms CSS 过渡）或主动执行态（dots/ring）出现，尊重 prefers-reduced-motion。
 */
import { useEffect, useRef } from 'react';
import { expressionOf, type PetFx, type PetState } from '@/lib/pet/mood';
import {
  PET_BODY_PATH,
  PET_BROWS,
  PET_EYES,
  PET_FX,
  PET_MOUTHS,
  PET_SHADOW,
  PET_SHEEN,
  PET_VIEWBOX,
  closedEyeArc,
} from '@/lib/pet/geometry';
import type { PetDesign } from '@/lib/pet/design';
import { PET_ACCESSORY_PATHS, PET_ACCESSORY_STYLE, PET_BODY_PATHS, paletteById } from '@/lib/pet/design';
import { cn } from '@/lib/utils';

let uidSeed = 0;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function Fx({ fx }: { fx: PetFx }) {
  if (fx === 'none') return null;
  switch (fx) {
    case 'sparkle':
      return (
        <g className="pet-fx-layer">
          {PET_FX.sparkles.map(({ x, y }) => (
            <path
              key={`${x}-${y}`}
              className="pet-fx sparkle"
              d={`M ${x} ${y - 4} Q ${x} ${y} ${x + 4} ${y} Q ${x} ${y} ${x} ${y + 4} Q ${x} ${y} ${x - 4} ${y} Q ${x} ${y} ${x} ${y - 4} Z`}
            />
          ))}
        </g>
      );
    case 'sweat':
      return <path className="pet-fx sweat" d={PET_FX.sweat} />;
    case 'zzz':
      return (
        <g className="pet-fx-layer">
          {PET_FX.zzz.map(({ x, y, s }) => (
            <path
              key={`${x}-${y}`}
              className="pet-fx zz"
              d={`M ${x} ${y} H ${x + s} L ${x} ${y + s} H ${x + s}`}
            />
          ))}
        </g>
      );
    case 'ring':
      return <circle className="pet-fx ring" cx={PET_FX.ring.cx} cy={PET_FX.ring.cy} r={PET_FX.ring.r} />;
    case 'bang':
      return (
        <g className="pet-fx bang">
          <rect
            x={PET_FX.bang.rect.x}
            y={PET_FX.bang.rect.y}
            width={PET_FX.bang.rect.w}
            height={PET_FX.bang.rect.h}
            rx={PET_FX.bang.rect.rx}
          />
          <circle cx={PET_FX.bang.dot.cx} cy={PET_FX.bang.dot.cy} r={PET_FX.bang.dot.r} />
        </g>
      );
    case 'dots':
      return (
        <g className="pet-fx-layer">
          {PET_FX.dots.map(({ x, y }, i) => (
            <circle key={x} className="pet-fx dot" cx={x} cy={y} r={2.3} style={{ animationDelay: `${i * 180}ms` }} />
          ))}
        </g>
      );
    default:
      return null;
  }
}

export interface PetAvatarProps {
  state: PetState;
  size: number;
  follow: boolean;
  decorative?: boolean;
  className?: string;
  /** 过渡期兼容字段（移除制作宠物后清理） */
  design?: PetDesign;
}

export function PetAvatar({ state, size, follow, decorative, className, design }: PetAvatarProps) {
  const expr = expressionOf(state);
  const uid = useRef(`p${++uidSeed}`).current;
  const svgRef = useRef<SVGSVGElement>(null);
  const pupilRefs = useRef<Array<SVGGElement | null>>([]);
  const boxRef = useRef<{ left: number; top: number; w: number; h: number } | null>(null);

  const palette = design ? paletteById(design.palette) : null;
  const bodyPath = design ? (PET_BODY_PATHS[design.species] ?? PET_BODY_PATH) : PET_BODY_PATH;
  const accessoryPaths = design && design.accessory !== 'none' ? PET_ACCESSORY_PATHS[design.accessory] : [];
  const accessoryStyle = design && design.accessory !== 'none' ? PET_ACCESSORY_STYLE[design.accessory] : 'fill';

  // 状态切换时重设基准视线（无弹簧、直接落位，由 CSS 过渡平滑处理）
  useEffect(() => {
    const t = `translate(${expr.gazeX.toFixed(2)} ${expr.gazeY.toFixed(2)})`;
    for (const p of pupilRefs.current) p?.setAttribute('transform', t);
  }, [expr.gazeX, expr.gazeY]);

  // 眼珠跟随指针：仅在指针移动时用单 rAF 写 DOM，停止移动后 0 帧开销
  useEffect(() => {
    if (!follow || prefersReducedMotion()) return;
    const svg = svgRef.current;
    if (!svg) return;
    let frame = 0;
    let lastMeasure = 0;
    let pending: { x: number; y: number } | null = null;

    const measure = () => {
      const r = svg.getBoundingClientRect();
      boxRef.current = { left: r.left, top: r.top, w: r.width, h: r.height };
    };
    const writeGaze = (dx: number, dy: number) => {
      const gx = Math.max(-3.6, Math.min(3.6, expr.gazeX + dx));
      const gy = Math.max(-2.8, Math.min(2.8, expr.gazeY + dy));
      const t = `translate(${gx.toFixed(2)} ${gy.toFixed(2)})`;
      for (const p of pupilRefs.current) p?.setAttribute('transform', t);
    };
    const onMove = (e: PointerEvent) => {
      const now = performance.now();
      pending = { x: e.clientX, y: e.clientY };
      if (!boxRef.current || now - lastMeasure > 1000) {
        measure();
        lastMeasure = now;
      }
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const box = boxRef.current;
        const p = pending;
        if (!box || !p || box.w === 0) return;
        const nx = Math.max(-1, Math.min(1, ((p.x - box.left) / box.w) * 2 - 1));
        const ny = Math.max(-1, Math.min(1, ((p.y - box.top) / box.h) * 2 - 1));
        writeGaze(nx * 2.8, ny * 2.1);
      });
    };
    const onLeave = () => {
      pending = null;
      writeGaze(0, 0);
    };
    const invalidate = () => {
      boxRef.current = null;
    };

    measure();
    window.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', onLeave);
    window.addEventListener('resize', invalidate, { passive: true });
    window.addEventListener('scroll', invalidate, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('resize', invalidate);
      window.removeEventListener('scroll', invalidate, { capture: true });
      if (frame) cancelAnimationFrame(frame);
    };
  }, [follow, expr.gazeX, expr.gazeY]);

  const gradientId = `petBody-${uid}`;
  const clipL = `petEyeL-${uid}`;
  const clipR = `petEyeR-${uid}`;
  const bodyGradient = `url(#${gradientId})`;
  const lid = Math.max(0, Math.min(1, expr.lidOpen));
  const lidHeight = Math.max(0, 2 * PET_EYES.ry * (1 - lid));
  const arcOpacity = lid <= 0.15 ? 1 : 0;
  const mouthFilled = expr.mouth === 'grin';

  return (
    <svg
      ref={svgRef}
      className={cn('pet-svg', className)}
      viewBox={`0 0 ${PET_VIEWBOX} ${PET_VIEWBOX}`}
      width={size}
      height={size}
      role={decorative ? 'presentation' : 'img'}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : `${design?.name ?? '书签精灵'}：${expr.aria}`}
      data-pet-state={state}
      data-testid="pet-avatar"
      style={
        palette
          ? {
              ['--pet-body-top' as string]: palette.top,
              ['--pet-body-bottom' as string]: palette.bottom,
              ...(palette.eye ? { ['--pet-eye' as string]: palette.eye } : {}),
              ...(palette.pupil ? { ['--pet-pupil' as string]: palette.pupil } : {}),
            }
          : undefined
      }
    >
      <defs>
        <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="30" y1="8" x2="62" y2="88">
          <stop offset="0" className="pet-body-top" />
          <stop offset="1" className="pet-body-bottom" />
        </linearGradient>
        <clipPath id={clipL}>
          <ellipse cx={PET_EYES.left.x} cy={PET_EYES.left.y} rx={PET_EYES.rx} ry={PET_EYES.ry} />
        </clipPath>
        <clipPath id={clipR}>
          <ellipse cx={PET_EYES.right.x} cy={PET_EYES.right.y} rx={PET_EYES.rx} ry={PET_EYES.ry} />
        </clipPath>
      </defs>

      <ellipse className="pet-shadow" cx={PET_SHADOW.cx} cy={PET_SHADOW.cy} rx={PET_SHADOW.rx} ry={PET_SHADOW.ry} />

      <g className="pet-body-group" style={{ transform: `rotate(${expr.tilt}deg)` }}>
        <path className="pet-body" d={bodyPath} fill={bodyGradient} />
        <path className="pet-rim" d={bodyPath} />
        <ellipse
          className="pet-sheen"
          cx={PET_SHEEN.cx}
          cy={PET_SHEEN.cy}
          rx={PET_SHEEN.rx}
          ry={PET_SHEEN.ry}
          transform={`rotate(${PET_SHEEN.rotate} ${PET_SHEEN.cx} ${PET_SHEEN.cy})`}
        />

        {[
          { key: 'L', c: PET_EYES.left, clip: clipL, idx: 0 },
          { key: 'R', c: PET_EYES.right, clip: clipR, idx: 1 },
        ].map(({ key, c, clip, idx }) => (
          <g key={key}>
            <g clipPath={`url(#${clip})`}>
              <ellipse className="pet-eye" cx={c.x} cy={c.y} rx={PET_EYES.rx} ry={PET_EYES.ry} />
              <g
                ref={(el) => {
                  pupilRefs.current[idx] = el;
                }}
                transform={`translate(${expr.gazeX} ${expr.gazeY})`}
              >
                <circle className="pet-pupil" cx={c.x} cy={c.y} r={PET_EYES.pupil * expr.pupilScale} />
                <circle
                  className="pet-catch"
                  cx={c.x + PET_EYES.catchOffset.x}
                  cy={c.y + PET_EYES.catchOffset.y}
                  r={PET_EYES.catch}
                />
              </g>
              <rect
                className="pet-lid"
                x={c.x - PET_EYES.rx}
                y={c.y - PET_EYES.ry}
                width={PET_EYES.rx * 2}
                height={lidHeight}
                fill={bodyGradient}
              />
            </g>
            <path className="pet-closed-line" d={closedEyeArc(c.x, c.y)} opacity={arcOpacity} />
          </g>
        ))}

        {[
          { b: PET_BROWS.left, inner: PET_BROWS.left.x + PET_BROWS.halfWidth, sign: -1 },
          { b: PET_BROWS.right, inner: PET_BROWS.right.x - PET_BROWS.halfWidth, sign: 1 },
        ].map(({ b, inner, sign }, i) => (
          <path
            key={`brow-${i}`}
            className="pet-brow"
            data-brow={i === 0 ? 'left' : 'right'}
            opacity={expr.browAlpha}
            transform={`rotate(${(sign * expr.browTilt).toFixed(2)} ${inner} ${b.y})`}
            d={`M ${b.x - PET_BROWS.halfWidth} ${b.y} Q ${b.x} ${b.y - PET_BROWS.arch * 2} ${b.x + PET_BROWS.halfWidth} ${b.y}`}
          />
        ))}

        <path
          className="pet-mouth"
          d={PET_MOUTHS[expr.mouth]}
          fill={mouthFilled ? 'currentColor' : 'none'}
        />

        {accessoryPaths.length > 0 && (
          <g
            className="pet-accessory"
            data-testid="pet-accessory"
            fill={accessoryStyle === 'fill' ? 'currentColor' : 'none'}
            stroke={accessoryStyle === 'stroke' ? 'currentColor' : 'none'}
          >
            {accessoryPaths.map((d, i) => (
              <path key={i} d={d} strokeWidth={accessoryStyle === 'stroke' ? 2 : 0} />
            ))}
          </g>
        )}

        <Fx fx={expr.fx} />
      </g>
    </svg>
  );
}
