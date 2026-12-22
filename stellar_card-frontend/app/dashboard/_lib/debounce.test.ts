import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDebouncer } from './debounce';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createDebouncer', () => {
  it('does not call the function until the wait has passed', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    d('a');
    vi.advanceTimersByTime(299);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('a');
  });

  it('restarts the wait on every call and uses only the latest arguments', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    d('a');
    vi.advanceTimersByTime(200);
    d('ab');
    vi.advanceTimersByTime(200);
    d('abc');
    vi.advanceTimersByTime(299);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('abc');
  });

  it('runs again for a later burst', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    d(1);
    vi.advanceTimersByTime(300);
    d(2);
    vi.advanceTimersByTime(300);
    expect(fn.mock.calls).toEqual([[1], [2]]);
  });

  it('cancel drops the pending call', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    d('a');
    expect(d.pending()).toBe(true);
    d.cancel();
    expect(d.pending()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
  });

  it('flush runs the pending call immediately, once', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    d('a');
    d.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('a');
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(d.pending()).toBe(false);
  });

  it('flush and cancel do nothing when nothing is pending', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 300);
    expect(() => {
      d.flush();
      d.cancel();
    }).not.toThrow();
    expect(fn).not.toHaveBeenCalled();
  });

  it('a zero wait still defers to the next tick', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 0);
    d('x');
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(fn).toHaveBeenCalledWith('x');
  });

  it('passes multiple arguments through', () => {
    const fn = vi.fn();
    const d = createDebouncer(fn, 10);
    d('a', 2, true);
    vi.advanceTimersByTime(10);
    expect(fn).toHaveBeenCalledWith('a', 2, true);
  });
});
