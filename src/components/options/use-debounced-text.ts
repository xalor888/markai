/**
 * ── 文本字段的"输入即时、保存去抖" ──
 *
 * 设置页的文本项（Base URL、API Key、模型、称呼、自定义请求头）以前是
 * `onChange → store.update()`：每敲一个字都同步换一份 config 对象，
 * 整棵 ConfigForm（13 个分区、46 行控件）跟着重渲染一次。
 * 实测单键延迟 30–65ms，连续输入时肉眼可见地跟不上手。
 *
 * 这里把"显示"和"落库"拆开：
 *  - 输入框用本地 state 立即回显（受控，不会跳字）；
 *  - 停止输入 300ms 后才写 store（一次重渲染，而不是每个字符一次）；
 *  - 失焦、回车、组件卸载都会立刻 flush，不会丢最后一个字。
 *
 * 外部值变化（另一个窗口改了配置）在未编辑时同步回输入框；
 * 正在输入时不覆盖，避免把光标和已敲的内容打断。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** 只依赖 target.value 的最小事件形状：Input/Textarea 的 ChangeEvent 都满足它 */
export interface ValueChange {
  target: { value: string };
}

export interface DebouncedText {
  value: string;
  onChange: (e: ValueChange) => void;
  /** 立刻提交待写入的值（失焦 / 回车 / 卸载） */
  flush: () => void;
  /** 用外部值重置本地草稿（例如"恢复默认"之后） */
  reset: (next: string) => void;
}

export interface DebounceClock {
  schedule: (fn: () => void, ms: number) => number;
  cancel: (handle: number) => void;
}

export interface DebouncedCommit {
  /** 记录一个新值；delay 内再次 push 会覆盖并重新计时 */
  push: (value: string) => void;
  /** 立刻提交待写入的值（没有待写入时什么也不做） */
  flush: () => void;
  /** 丢弃待写入的值（不提交） */
  cancel: () => void;
  /** 当前是否有尚未提交的值 */
  pending: () => boolean;
}

/**
 * 去抖提交的纯逻辑（不依赖 React / 浏览器，便于单测）。
 *
 * 之所以把这段抽出来：去抖一旦写错，表现是"最后一个字没保存"——
 * 这种错误在界面上几乎看不出来，只能靠可执行的用例守住。
 */
export function createDebouncedCommit(
  commit: (value: string) => void,
  delay: number,
  clock: DebounceClock,
): DebouncedCommit {
  let queued: string | null = null;
  let handle: number | null = null;

  const cancel = () => {
    if (handle !== null) {
      clock.cancel(handle);
      handle = null;
    }
    queued = null;
  };

  const flush = () => {
    if (handle !== null) {
      clock.cancel(handle);
      handle = null;
    }
    const value = queued;
    queued = null;
    if (value !== null) commit(value);
  };

  const push = (value: string) => {
    queued = value;
    if (handle !== null) clock.cancel(handle);
    handle = clock.schedule(() => {
      handle = null;
      const next = queued;
      queued = null;
      if (next !== null) commit(next);
    }, delay);
  };

  return { push, flush, cancel, pending: () => queued !== null };
}

export function useDebouncedText(
  external: string,
  commit: (e: ValueChange) => void,
  delay = 300,
): DebouncedText {
  const [value, setValue] = useState(external);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const debounced = useMemo(
    () =>
      createDebouncedCommit((next) => commitRef.current({ target: { value: next } }), delay, {
        schedule: (fn, ms) => window.setTimeout(fn, ms),
        cancel: (h) => window.clearTimeout(h),
      }),
    [delay],
  );

  const flush = useCallback(() => debounced.flush(), [debounced]);

  const onChange = useCallback(
    (e: ValueChange) => {
      const next = e.target.value;
      setValue(next);
      debounced.push(next);
    },
    [debounced],
  );

  const reset = useCallback((next: string) => {
    debounced.cancel();
    setValue(next);
  }, [debounced]);

  // 外部值变化：没有本地未提交改动时跟随（跨窗口同步 / 恢复默认）
  useEffect(() => {
    if (debounced.pending()) return;
    setValue((prev) => (prev === external ? prev : external));
  }, [external, debounced]);

  // 卸载前把最后一个字写下去，否则切页/关页会丢输入
  useEffect(
    () => () => {
      debounced.flush();
    },
    [debounced],
  );

  return {
    value,
    onChange,
    flush,
    reset,
  };
}
