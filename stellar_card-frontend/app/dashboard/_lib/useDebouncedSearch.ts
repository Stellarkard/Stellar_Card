// React binding for the debounced search state (#860). All behaviour lives
// in searchController.ts; this only connects it to React.

'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { SEARCH_DEBOUNCE_MS, createSearchController } from './searchController';

export { SEARCH_DEBOUNCE_MS };

export function useDebouncedSearch(delayMs: number = SEARCH_DEBOUNCE_MS) {
  const [controller] = useState(() => createSearchController(delayMs));
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  // A pending update must not fire after the page is gone.
  useEffect(() => () => controller.dispose(), [controller]);

  return {
    input: state.input,
    query: state.query,
    isPending: state.isPending,
    setInput: controller.setInput,
    clear: controller.clear,
    flush: controller.flush,
  };
}
