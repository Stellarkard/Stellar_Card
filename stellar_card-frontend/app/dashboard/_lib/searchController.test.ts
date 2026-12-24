import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SEARCH_DEBOUNCE_MS, createSearchController } from './searchController';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('search controller (300ms debounced input)', () => {
  it('defaults to a 300ms delay', () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
  });

  it('starts empty and not pending', () => {
    expect(createSearchController().getState()).toEqual({ input: '', query: '', isPending: false });
  });

  it('updates the input immediately but the query only after 300ms', () => {
    const c = createSearchController();
    c.setInput('vis');
    expect(c.getState()).toEqual({ input: 'vis', query: '', isPending: true });
    vi.advanceTimersByTime(299);
    expect(c.getState().query).toBe('');
    vi.advanceTimersByTime(1);
    expect(c.getState()).toEqual({ input: 'vis', query: 'vis', isPending: false });
  });

  it('keeps waiting while the user keeps typing and filters once, on the final text', () => {
    const c = createSearchController();
    const seen: string[] = [];
    c.subscribe(() => seen.push(c.getState().query));
    for (const text of ['v', 'vi', 'vis', 'visa']) {
      c.setInput(text);
      vi.advanceTimersByTime(200);
    }
    expect(c.getState().query).toBe('');
    vi.advanceTimersByTime(100);
    expect(c.getState().query).toBe('visa');
    // The query changed exactly once, so the filter ran once, not four times.
    expect(seen.filter((q) => q === 'visa')).toHaveLength(1);
    expect(seen.filter((q) => q !== '' && q !== 'visa')).toEqual([]);
  });

  it('clear empties both at once and does not wait', () => {
    const c = createSearchController();
    c.setInput('abc');
    vi.advanceTimersByTime(300);
    expect(c.getState().query).toBe('abc');
    c.clear();
    expect(c.getState()).toEqual({ input: '', query: '', isPending: false });
  });

  it('clear cancels a pending update so the old text cannot come back', () => {
    const c = createSearchController();
    c.setInput('abc');
    c.clear();
    vi.advanceTimersByTime(1000);
    expect(c.getState()).toEqual({ input: '', query: '', isPending: false });
  });

  it('flush applies the typed text right away, once', () => {
    const c = createSearchController();
    const listener = vi.fn();
    c.setInput('abc');
    c.subscribe(listener);
    c.flush();
    expect(c.getState().query).toBe('abc');
    vi.advanceTimersByTime(1000);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('flush does nothing when nothing is pending', () => {
    const c = createSearchController();
    expect(() => c.flush()).not.toThrow();
    expect(c.getState().query).toBe('');
  });

  it('typing back to the current query ends pending without a visible change', () => {
    const c = createSearchController();
    c.setInput('a');
    vi.advanceTimersByTime(300);
    c.setInput('ab');
    c.setInput('a');
    vi.advanceTimersByTime(300);
    expect(c.getState()).toEqual({ input: 'a', query: 'a', isPending: false });
  });

  it('keeps the same state object between changes (stable snapshot for React)', () => {
    const c = createSearchController();
    c.setInput('a');
    vi.advanceTimersByTime(300);
    const before = c.getState();
    c.setInput('a'); // same text again: nothing changed
    vi.advanceTimersByTime(300);
    expect(c.getState()).toBe(before);
  });

  it('notifies subscribers on input and query changes, and not after unsubscribe', () => {
    const c = createSearchController();
    const listener = vi.fn();
    const unsubscribe = c.subscribe(listener);
    c.setInput('a');
    expect(listener).toHaveBeenCalledTimes(1); // input changed
    vi.advanceTimersByTime(300);
    expect(listener).toHaveBeenCalledTimes(2); // query caught up
    unsubscribe();
    c.setInput('ab');
    vi.advanceTimersByTime(300);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('dispose cancels a pending update (no update after unmount)', () => {
    const c = createSearchController();
    const listener = vi.fn();
    c.subscribe(listener);
    c.setInput('abc');
    listener.mockClear();
    c.dispose();
    vi.advanceTimersByTime(1000);
    expect(listener).not.toHaveBeenCalled();
    expect(c.getState().query).toBe('');
  });

  it('honours a custom delay', () => {
    const c = createSearchController(50);
    c.setInput('x');
    vi.advanceTimersByTime(49);
    expect(c.getState().query).toBe('');
    vi.advanceTimersByTime(1);
    expect(c.getState().query).toBe('x');
  });

  it("keeps leading and trailing spaces in the input (trimming is the filter's job)", () => {
    const c = createSearchController();
    c.setInput('  a ');
    vi.advanceTimersByTime(300);
    expect(c.getState()).toEqual({ input: '  a ', query: '  a ', isPending: false });
  });
});
