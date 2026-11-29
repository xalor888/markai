/**
 * ── 活动式空闲计时器 ──
 *
 * 用途：长任务每收到一次进度就重新计时，真的卡住才触发超时。
 *
 * 关键约束是「任务结束后必须彻底失效」。只做 `clearTimeout` 是不够的：
 * 任务可能在被判定结束后**还有一次迟到的进度回调**（例如并发池里剩下的
 * worker 在 abort 之后才走到 `tick()`），那一回调会把定时器重新装上，
 * 于是进程/Service Worker 被一个 3 分钟的空定时器吊住。
 *
 * 这里用一个 `settled` 标志把「释放后再次 bump」变成空操作，定时器只在
 * 释放前存在。
 */

export interface IdleGuard {
  /** 重新计时；守卫已释放后是空操作 */
  bump(): void;
  /** 释放：清掉定时器，并让后续 bump 不再生效 */
  dispose(): void;
  /** 超时是否已经触发 */
  readonly fired: boolean;
  /** 是否已释放 */
  readonly settled: boolean;
}

export function createIdleGuard(timeoutMs: number, onTimeout: () => void): IdleGuard {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let fired = false;

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const bump = () => {
    if (settled) return;
    clear();
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      onTimeout();
    }, timeoutMs);
  };

  const dispose = () => {
    settled = true;
    clear();
  };

  bump();

  return {
    bump,
    dispose,
    get fired() {
      return fired;
    },
    get settled() {
      return settled;
    },
  };
}
