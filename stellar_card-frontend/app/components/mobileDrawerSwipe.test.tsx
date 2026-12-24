// Tests for the MobileDrawer swipe rules (issue #848).

import { describe, it, expect } from 'vitest';
import {
  FLICK_MIN_DISTANCE_PX,
  SWIPE_DISTANCE_PX,
  clampDragOffset,
  lockAxis,
  shouldDismissSwipe,
} from './mobileDrawerSwipe';

describe('shouldDismissSwipe', () => {
  it('closes for a long drag at any speed', () => {
    expect(shouldDismissSwipe(SWIPE_DISTANCE_PX + 1, 1000)).toBe(true);
    expect(shouldDismissSwipe(200, 2000)).toBe(true);
  });

  it('does not close at exactly the distance threshold without a flick', () => {
    expect(shouldDismissSwipe(SWIPE_DISTANCE_PX, 1000)).toBe(false);
  });

  it('closes a short but fast flick', () => {
    // 30px in 40ms is 0.75px/ms, above the 0.5px/ms threshold.
    expect(shouldDismissSwipe(30, 40)).toBe(true);
  });

  it('does not close a short slow drag', () => {
    // 30px in 400ms is 0.075px/ms.
    expect(shouldDismissSwipe(30, 400)).toBe(false);
  });

  it('ignores very small drags even when they are fast', () => {
    expect(shouldDismissSwipe(FLICK_MIN_DISTANCE_PX - 1, 1)).toBe(false);
  });

  it('does not divide by zero on an instant touch', () => {
    expect(shouldDismissSwipe(30, 0)).toBe(false);
  });

  it('never closes on a rightward or zero drag', () => {
    expect(shouldDismissSwipe(-100, 10)).toBe(false);
    expect(shouldDismissSwipe(0, 10)).toBe(false);
  });
});

describe('clampDragOffset', () => {
  it('follows a leftward drag', () => {
    expect(clampDragOffset(-42)).toBe(-42);
  });

  it('does not let the drawer move right past its resting place', () => {
    expect(clampDragOffset(25)).toBe(0);
    expect(clampDragOffset(0)).toBe(0);
  });
});

describe('lockAxis', () => {
  it('waits until the finger has moved far enough to decide', () => {
    expect(lockAxis(3, 2)).toBeNull();
  });

  it('classes a mostly horizontal move as x', () => {
    expect(lockAxis(-30, 5)).toBe('x');
  });

  it('classes a mostly vertical move as y so the page can scroll', () => {
    expect(lockAxis(4, -40)).toBe('y');
  });
});
