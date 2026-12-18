// Swipe-to-dismiss rules for MobileDrawer (issue #848). Pure functions, so the
// thresholds are testable without a DOM.

/** A drag longer than this closes the drawer, whatever the speed. */
export const SWIPE_DISTANCE_PX = 60;
/** A shorter drag still closes the drawer when it is fast enough (a flick). */
export const FLICK_MIN_DISTANCE_PX = 20;
export const FLICK_VELOCITY_PX_PER_MS = 0.5;
/** Movement needed before the gesture is classed as horizontal or vertical. */
export const AXIS_LOCK_PX = 8;

/** The drawer only follows a leftward drag: it closes to the left, so the offset is never positive. */
export function clampDragOffset(dx: number): number {
  return Math.min(0, dx);
}

/**
 * @param distancePx  How far the drawer was dragged left, as a positive number.
 * @param elapsedMs   Time from touch start to touch end.
 */
export function shouldDismissSwipe(distancePx: number, elapsedMs: number): boolean {
  if (distancePx > SWIPE_DISTANCE_PX) return true;
  if (distancePx < FLICK_MIN_DISTANCE_PX || elapsedMs <= 0) return false;
  return distancePx / elapsedMs >= FLICK_VELOCITY_PX_PER_MS;
}

/** Decide whether a touch that has moved (dx, dy) is a horizontal or vertical gesture. */
export function lockAxis(dx: number, dy: number): 'x' | 'y' | null {
  if (Math.abs(dx) < AXIS_LOCK_PX && Math.abs(dy) < AXIS_LOCK_PX) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}
