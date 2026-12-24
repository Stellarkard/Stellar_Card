// A debouncer that can be cancelled and flushed (#860). The shared
// `debounce` in app/lib/performance.ts cannot be cancelled, which leaks a
// pending call after unmount and makes "clear" impossible to do instantly.

export interface Debounced<A extends unknown[]> {
  (...args: A): void;
  /** Drops any pending call. */
  cancel(): void;
  /** Runs the pending call now, if there is one. */
  flush(): void;
  /** True while a call is waiting. */
  pending(): boolean;
}

export function createDebouncer<A extends unknown[]>(
  fn: (...args: A) => void,
  waitMs: number,
): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: A | null = null;

  const debounced = ((...args: A) => {
    lastArgs = args;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const run = lastArgs;
      lastArgs = null;
      if (run) fn(...run);
    }, waitMs);
  }) as Debounced<A>;

  debounced.cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    lastArgs = null;
  };

  debounced.flush = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    const run = lastArgs;
    lastArgs = null;
    if (run) fn(...run);
  };

  debounced.pending = () => timer !== null;

  return debounced;
}
