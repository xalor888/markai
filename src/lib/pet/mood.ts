/**
 * ── 宠物状态与表情表（真实状态驱动） ──
 *
 * 原则：
 *  1. 表情只由真实应用状态决定（报错 / 执行中 / 待确认 / 成功 / 聚焦 / 闲置），不做随机动画；
 *  2. 表情表是纯数据，只描述最终渲染需要的几何属性（眼皮、瞳孔、眉角、嘴形、倾斜、状态标记），
 *     渲染层不写 `if (state === ...)` 分支。
 */

export type PetState =
  | 'sleeping'
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'talking'
  | 'happy'
  | 'worried'
  | 'error';

export type MouthShape = 'smile' | 'grin' | 'flat' | 'wavy' | 'frown' | 'sleep';

export type PetFx = 'none' | 'sparkle' | 'sweat' | 'zzz' | 'ring' | 'bang' | 'dots';

export interface PetExpression {
  /** 读屏与悬停提示 */
  aria: string;
  /** 眼皮开合：0 = 闭合，1 = 全开 */
  lidOpen: number;
  /** 瞳孔缩放比例 */
  pupilScale: number;
  /** 基准视线偏移（viewBox 单位，限制在 [-3, 3] 内） */
  gazeX: number;
  gazeY: number;
  /** 眉毛倾角（度）：正值 = 眉头下压（专注/报错），负值 = 眉头抬起（担心） */
  browTilt: number;
  /** 眉毛不透明度：待机时隐藏，需要区分情绪时显示 */
  browAlpha: number;
  /** 嘴形 */
  mouth: MouthShape;
  /** 整体倾角（度） */
  tilt: number;
  /** 状态标记 */
  fx: PetFx;
}

export const EXPRESSIONS: Record<PetState, PetExpression> = {
  sleeping: {
    aria: '休眠中',
    lidOpen: 0,
    pupilScale: 0.85,
    gazeX: 0,
    gazeY: 1,
    browTilt: 0,
    browAlpha: 0.2,
    mouth: 'sleep',
    tilt: -4,
    fx: 'zzz',
  },
  idle: {
    aria: '待机中',
    lidOpen: 1,
    pupilScale: 1,
    gazeX: 0,
    gazeY: 0,
    browTilt: 0,
    browAlpha: 0,
    mouth: 'smile',
    tilt: 0,
    fx: 'none',
  },
  listening: {
    aria: '等待输入',
    lidOpen: 1,
    pupilScale: 0.95,
    gazeX: 0,
    gazeY: -0.4,
    browTilt: -3,
    browAlpha: 0.3,
    mouth: 'flat',
    tilt: -2,
    fx: 'none',
  },
  thinking: {
    aria: '正在思考',
    lidOpen: 0.65,
    pupilScale: 0.88,
    gazeX: 1,
    gazeY: -1.6,
    browTilt: 5,
    browAlpha: 0.5,
    mouth: 'wavy',
    tilt: 3,
    fx: 'dots',
  },
  working: {
    aria: '正在执行操作',
    lidOpen: 0.8,
    pupilScale: 0.9,
    gazeX: 0,
    gazeY: 1.4,
    browTilt: 6,
    browAlpha: 0.55,
    mouth: 'flat',
    tilt: 1.5,
    fx: 'ring',
  },
  talking: {
    aria: '正在回复',
    lidOpen: 0.95,
    pupilScale: 1,
    gazeX: 0,
    gazeY: 0,
    browTilt: -2,
    browAlpha: 0.25,
    mouth: 'grin',
    tilt: 0,
    fx: 'none',
  },
  happy: {
    aria: '操作完成',
    lidOpen: 0.45,
    pupilScale: 1,
    gazeX: 0,
    gazeY: 0,
    browTilt: -10,
    browAlpha: 0.65,
    mouth: 'grin',
    tilt: 0,
    fx: 'sparkle',
  },
  worried: {
    aria: '有待确认的删除提议',
    lidOpen: 1,
    pupilScale: 0.85,
    gazeX: 0,
    gazeY: 0.6,
    browTilt: -12,
    browAlpha: 0.85,
    mouth: 'wavy',
    tilt: -3.5,
    fx: 'sweat',
  },
  error: {
    aria: '操作出错',
    lidOpen: 0.72,
    pupilScale: 0.82,
    gazeX: 0,
    gazeY: 0.6,
    browTilt: 12,
    browAlpha: 0.92,
    mouth: 'frown',
    tilt: -5,
    fx: 'bang',
  },
};

export const SUCCESS_LATCH_MS = 2_400;
export const FAILURE_LATCH_MS = 1_800;
export const SLEEP_AFTER_MS = 8 * 60_000;

export interface PetSignals {
  phase: 'connecting' | 'thinking' | 'streaming' | 'tool' | 'retrying' | null;
  pendingDeletions: number;
  awaitingUser: boolean;
  loadError: boolean;
  chatError: boolean;
  focused: boolean;
  lastSuccessAt: number;
  lastFailureAt: number;
  lastActiveAt: number;
}

const ACTIVE_STATES = new Set<PetState>(['thinking', 'working', 'talking']);
const LATCHED_STATES = new Set<PetState>(['happy', 'error']);

/** 纯函数：真实信号 → 当前状态（不含驻留窗口） */
export function resolvePetState(signals: PetSignals, now: number): PetState {
  if (signals.lastFailureAt > 0 && now - signals.lastFailureAt < FAILURE_LATCH_MS) return 'error';
  if (signals.chatError || signals.loadError) return 'error';

  switch (signals.phase) {
    case 'tool':
      return 'working';
    case 'thinking':
    case 'connecting':
    case 'retrying':
      return 'thinking';
    case 'streaming':
      return 'talking';
    default:
      break;
  }

  if (signals.lastSuccessAt > 0 && now - signals.lastSuccessAt < SUCCESS_LATCH_MS) return 'happy';
  if (signals.pendingDeletions > 0) return 'worried';
  if (signals.awaitingUser || signals.focused) return 'listening';

  const idleFor = signals.lastActiveAt > 0 ? now - signals.lastActiveAt : 0;
  if (idleFor >= SLEEP_AFTER_MS) return 'sleeping';

  return 'idle';
}

/**
 * 极简状态协调器：
 *  · 给 happy / error 一个短驻留窗，防止刚切完就被普通空闲信号盖掉；
 *  · 新任务（thinking / working / talking）可立即打断驻留，且任务态内部切换零延迟。
 */
export class PetDirector {
  private current: PetState = 'idle';
  private holdUntil = 0;

  get state(): PetState {
    return this.current;
  }

  update(signals: PetSignals, now: number): PetState {
    const desired = resolvePetState(signals, now);
    if (desired === this.current) return this.current;

    // 报错与完成给短驻留
    if (LATCHED_STATES.has(desired)) {
      this.current = desired;
      this.holdUntil = now + (desired === 'error' ? FAILURE_LATCH_MS : SUCCESS_LATCH_MS);
      return desired;
    }

    // 任务态可直接打断驻留，且任务态内部自由切换
    if (ACTIVE_STATES.has(desired)) {
      this.current = desired;
      if (!ACTIVE_STATES.has(this.current)) this.holdUntil = now + 300;
      return desired;
    }

    // 驻留期内忽略普通状态回退
    if (now < this.holdUntil) return this.current;

    this.current = desired;
    this.holdUntil = now + 300;
    return desired;
  }
}

export function expressionOf(state: PetState): PetExpression {
  return EXPRESSIONS[state] ?? EXPRESSIONS.idle;
}
