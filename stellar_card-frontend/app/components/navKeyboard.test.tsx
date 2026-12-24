// Tests for the shared arrow-key helper (issue #853).

import { describe, it, expect } from 'vitest';
import { stepIndex } from './navKeyboard';

describe('stepIndex', () => {
  it('moves right and down by one', () => {
    expect(stepIndex('ArrowRight', 0, 3)).toBe(1);
    expect(stepIndex('ArrowDown', 1, 3)).toBe(2);
  });

  it('moves left and up by one', () => {
    expect(stepIndex('ArrowLeft', 2, 3)).toBe(1);
    expect(stepIndex('ArrowUp', 1, 3)).toBe(0);
  });

  it('starts at the first item going forward and the last going back when nothing has focus', () => {
    expect(stepIndex('ArrowDown', -1, 3)).toBe(0);
    expect(stepIndex('ArrowUp', -1, 3)).toBe(2);
  });

  it('stops at the ends when not wrapping', () => {
    expect(stepIndex('ArrowRight', 2, 3)).toBe(2);
    expect(stepIndex('ArrowLeft', 0, 3)).toBe(0);
  });

  it('wraps past the ends when wrap is set', () => {
    expect(stepIndex('ArrowRight', 2, 3, true)).toBe(0);
    expect(stepIndex('ArrowLeft', 0, 3, true)).toBe(2);
  });

  it('jumps to the first and last item with Home and End', () => {
    expect(stepIndex('Home', 2, 5)).toBe(0);
    expect(stepIndex('End', 0, 5)).toBe(4);
  });

  it('returns null for keys that are not list keys', () => {
    expect(stepIndex('Enter', 0, 3)).toBeNull();
    expect(stepIndex('a', 0, 3)).toBeNull();
    expect(stepIndex('Tab', 0, 3)).toBeNull();
  });

  it('returns null for an empty list', () => {
    expect(stepIndex('ArrowDown', -1, 0)).toBeNull();
    expect(stepIndex('Home', -1, 0)).toBeNull();
  });

  it('handles a single item: every movement stays on that item', () => {
    expect(stepIndex('ArrowRight', 0, 1)).toBe(0);
    expect(stepIndex('ArrowRight', 0, 1, true)).toBe(0);
    expect(stepIndex('End', 0, 1)).toBe(0);
  });
});
