// Shared arrow-key handling for tab and menu lists (issue #853).
// Pure, so it is tested without a DOM. ResponsiveNav and TabNav both use it.

/**
 * The index to focus after a key press, or null if the key is not a list key.
 *
 * @param key      KeyboardEvent.key
 * @param current  Index of the focused item, or -1 when nothing in the list has focus.
 * @param length   Number of items in the list.
 * @param wrap     Whether Left/Right past the end wraps round. Tabs wrap; menus stop at the ends.
 */
export function stepIndex(key: string, current: number, length: number, wrap = false): number | null {
  if (length <= 0) return null;
  const last = length - 1;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      if (current < 0) return 0;
      if (current >= last) return wrap ? 0 : last;
      return current + 1;
    case 'ArrowLeft':
    case 'ArrowUp':
      if (current < 0) return last;
      if (current <= 0) return wrap ? last : 0;
      return current - 1;
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}
