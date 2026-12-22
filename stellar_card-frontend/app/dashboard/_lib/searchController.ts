// Debounced search state (#860), without React so it can be unit tested.
//
// `input` is what is in the box and changes on every keystroke. `query` is
// what the table filters on and follows `input` once typing has paused for
// `delayMs`. Clearing is the one exception: it applies at once and cancels
// anything still waiting, so a late update can never bring the old text back.

import { createDebouncer } from './debounce';

export const SEARCH_DEBOUNCE_MS = 300;

export interface SearchState {
  /** The text in the input. Updates immediately. */
  input: string;
  /** The debounced text the filter runs on. */
  query: string;
  /** True while `query` has not caught up with `input` yet. */
  isPending: boolean;
}

export interface SearchController {
  getState(): SearchState;
  subscribe(listener: () => void): () => void;
  setInput(value: string): void;
  /** Empty the box and the query immediately. */
  clear(): void;
  /** Apply the typed text now instead of waiting. */
  flush(): void;
  /** Cancel any pending update (call on unmount). */
  dispose(): void;
}

export function createSearchController(delayMs: number = SEARCH_DEBOUNCE_MS): SearchController {
  let state: SearchState = { input: '', query: '', isPending: false };
  const listeners = new Set<() => void>();

  const set = (next: Pick<SearchState, 'input' | 'query'>) => {
    // Replace the object only when something changed, so React's
    // useSyncExternalStore sees a stable snapshot between changes.
    if (next.input === state.input && next.query === state.query) return;
    state = { ...next, isPending: next.input !== next.query };
    for (const listener of [...listeners]) listener();
  };

  const applyQuery = (query: string) => set({ input: state.input, query });
  const debouncer = createDebouncer(applyQuery, delayMs);

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setInput(value) {
      set({ input: value, query: state.query });
      debouncer(value);
    },
    clear() {
      debouncer.cancel();
      set({ input: '', query: '' });
    },
    flush() {
      debouncer.flush();
    },
    dispose() {
      debouncer.cancel();
    },
  };
}
