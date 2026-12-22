import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  POLL_INTERVAL_MS,
  RECONNECT_DELAY_MS,
  changedStatusIds,
  connectLiveOrders,
  mergeLiveStatuses,
  parseOrderEvent,
  snapshotStatuses,
  type EventSourceLike,
  type LiveConnectionState,
  type LiveOrdersConnection,
} from './liveStatus';
import type { Order } from '../_lib/types';

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  readyState = 0; // CONNECTING
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closeCalls = 0;
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closeCalls += 1;
    this.readyState = 2; // CLOSED
  }

  // ── test helpers ──
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
  /** `fatal` = the browser gave up (readyState CLOSED); otherwise it will retry itself. */
  fail(fatal = false) {
    this.readyState = fatal ? 2 : 0;
    this.onerror?.({});
  }
}

const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!;
const URL = '/api/admin-proxy/dashboard/stream';

function setup(overrides: Partial<Parameters<typeof connectLiveOrders>[0]> = {}) {
  const onOrderEvent = vi.fn();
  const onPoll = vi.fn(() => undefined as void | Promise<void>);
  const states: LiveConnectionState[] = [];
  const connection: LiveOrdersConnection = connectLiveOrders({
    url: URL,
    createEventSource: (url) => new FakeEventSource(url),
    onOrderEvent,
    onPoll,
    onStateChange: (s) => states.push(s),
    ...overrides,
  });
  return { connection, onOrderEvent, onPoll, states };
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('constants', () => {
  it('polls every 5 seconds', () => {
    expect(POLL_INTERVAL_MS).toBe(5000);
  });
});

describe('parseOrderEvent', () => {
  const valid = {
    type: 'order',
    order_id: 'o1',
    api_key_id: 'k1',
    status: 'delivered',
    updated_at: '2026-01-01T00:00:00Z',
  };

  it('reads a JSON string payload', () => {
    expect(parseOrderEvent(JSON.stringify(valid))).toEqual({
      orderId: 'o1',
      status: 'delivered',
      updatedAt: '2026-01-01T00:00:00Z',
    });
  });

  it('reads an already-parsed object', () => {
    expect(parseOrderEvent(valid)?.orderId).toBe('o1');
  });

  it('allows a missing updated_at', () => {
    expect(parseOrderEvent({ order_id: 'o1', status: 'failed' })).toEqual({
      orderId: 'o1',
      status: 'failed',
      updatedAt: null,
    });
  });

  it('ignores unrelated fields', () => {
    expect(
      Object.keys(parseOrderEvent({ ...valid, secret: 'x', phase: 'p' }) ?? {}).sort(),
    ).toEqual(['orderId', 'status', 'updatedAt']);
  });

  it.each([
    ['invalid JSON', '{not json'],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['a number', 5],
    ['an array', [1, 2]],
    ['a JSON string of a primitive', '"hello"'],
    ['no order_id', { status: 'x' }],
    ['no status', { order_id: 'o1' }],
    ['a numeric order_id', { order_id: 7, status: 'x' }],
    ['an empty order_id', { order_id: '', status: 'x' }],
    ['an empty status', { order_id: 'o1', status: '' }],
    ['a non-string status', { order_id: 'o1', status: { a: 1 } }],
    ['an oversized order_id', { order_id: 'x'.repeat(201), status: 'x' }],
    ['an oversized payload', 'x'.repeat(10_001)],
  ])('drops %s', (_name, data) => {
    expect(parseOrderEvent(data)).toBeNull();
  });

  it('treats a non-string updated_at as missing', () => {
    expect(parseOrderEvent({ order_id: 'o1', status: 'x', updated_at: 12 })?.updatedAt).toBeNull();
  });
});

describe('connectLiveOrders: connecting and events', () => {
  it('opens one EventSource to the given URL on start, in the connecting state', () => {
    const { connection } = setup();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(latest().url).toBe(URL);
    expect(connection.getState()).toBe('connecting');
  });

  it('becomes live once the stream opens', () => {
    const { connection, states } = setup();
    latest().open();
    expect(connection.getState()).toBe('live');
    expect(states).toEqual(['live']);
  });

  it('passes valid order events to the handler', () => {
    const { onOrderEvent } = setup();
    latest().open();
    latest().emit(
      'order',
      JSON.stringify({ order_id: 'o1', status: 'delivered', updated_at: 'u' }),
    );
    expect(onOrderEvent).toHaveBeenCalledWith({
      orderId: 'o1',
      status: 'delivered',
      updatedAt: 'u',
    });
  });

  it('drops malformed events without throwing or calling the handler', () => {
    const { onOrderEvent } = setup();
    latest().open();
    expect(() => {
      latest().emit('order', '{broken');
      latest().emit('order', JSON.stringify({ nope: 1 }));
      latest().emit('order', undefined);
    }).not.toThrow();
    expect(onOrderEvent).not.toHaveBeenCalled();
  });

  it('does not poll while the stream is healthy', () => {
    const { onPoll } = setup();
    latest().open();
    vi.advanceTimersByTime(POLL_INTERVAL_MS * 5);
    expect(onPoll).not.toHaveBeenCalled();
  });
});

describe('connectLiveOrders: fallback to polling', () => {
  it('falls back to polling when the stream errors, polling at once to catch up', () => {
    const { connection, onPoll, states } = setup();
    latest().open();
    latest().fail();
    expect(connection.getState()).toBe('polling');
    expect(states).toEqual(['live', 'polling']);
    expect(onPoll).toHaveBeenCalledTimes(1);
  });

  // Async advance: a poll is awaited, so its microtask must run between ticks.
  it('then polls every 5 seconds, not before', async () => {
    const { onPoll } = setup();
    latest().fail();
    expect(onPoll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1);
    expect(onPoll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(onPoll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(onPoll).toHaveBeenCalledTimes(5);
  });

  it('falls back when the stream fails before it ever opened', () => {
    const { connection, onPoll } = setup();
    latest().fail();
    expect(connection.getState()).toBe('polling');
    expect(onPoll).toHaveBeenCalled();
  });

  it('does not start a second poll timer on repeated errors', async () => {
    const { onPoll } = setup();
    latest().fail();
    latest().fail();
    latest().fail();
    expect(onPoll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(onPoll).toHaveBeenCalledTimes(2);
  });

  it('lets the browser retry a recoverable error itself and stops polling when it reopens', async () => {
    const { connection, onPoll } = setup();
    const source = latest();
    source.fail(false); // CONNECTING: browser reconnects on its own
    expect(FakeEventSource.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    const pollsWhileDown = onPoll.mock.calls.length;
    source.open();
    expect(connection.getState()).toBe('live');
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(onPoll.mock.calls.length).toBe(pollsWhileDown);
  });

  it('opens a fresh stream after a fatal error and goes live again when it connects', async () => {
    const { connection, onPoll } = setup();
    const first = latest();
    first.fail(true); // CLOSED: the browser gave up
    expect(first.closeCalls).toBeGreaterThan(0);
    expect(FakeEventSource.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(FakeEventSource.instances).toHaveLength(2);
    latest().open();
    expect(connection.getState()).toBe('live');
    const polls = onPoll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(onPoll.mock.calls.length).toBe(polls);
  });

  it('keeps retrying with a fresh stream while it stays down, and keeps polling', () => {
    const { connection } = setup();
    for (let attempt = 1; attempt <= 3; attempt++) {
      latest().fail(true);
      vi.advanceTimersByTime(RECONNECT_DELAY_MS);
      expect(FakeEventSource.instances).toHaveLength(attempt + 1);
    }
    expect(connection.getState()).toBe('polling');
  });

  it('ignores events from a replaced stream', () => {
    const { onOrderEvent } = setup();
    const old = latest();
    old.fail(true);
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    old.emit('order', { order_id: 'o1', status: 'x' });
    old.open();
    expect(onOrderEvent).not.toHaveBeenCalled();
  });

  it('never stacks polls: a slow poll is not started again until it finishes', async () => {
    let finish: () => void = () => {};
    const slow = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    setup({ onPoll: slow });
    latest().fail();
    vi.advanceTimersByTime(POLL_INTERVAL_MS * 3);
    expect(slow).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it('survives a failing poll and polls again next time', async () => {
    const onPoll = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    setup({ onPoll });
    latest().fail();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(onPoll).toHaveBeenCalledTimes(2);
  });

  it('falls back to polling, and retries later, when EventSource cannot be created', () => {
    const create = vi.fn(() => {
      throw new Error('blocked');
    });
    const { connection, onPoll } = setup({ createEventSource: create });
    expect(connection.getState()).toBe('polling');
    expect(onPoll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(RECONNECT_DELAY_MS);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('honours custom intervals', async () => {
    const { onPoll } = setup({ pollIntervalMs: 1000, reconnectDelayMs: 2000 });
    latest().fail(true);
    expect(onPoll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onPoll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});

describe('connectLiveOrders: cleanup', () => {
  it('close() closes the EventSource, stops polling and cancels reconnects', () => {
    const { connection, onPoll } = setup();
    const source = latest();
    source.fail(true);
    const polls = onPoll.mock.calls.length;
    connection.close();
    expect(connection.getState()).toBe('closed');
    vi.advanceTimersByTime(RECONNECT_DELAY_MS * 3 + POLL_INTERVAL_MS * 3);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(onPoll.mock.calls.length).toBe(polls);
  });

  it('close() while live closes the stream', () => {
    const { connection } = setup();
    const source = latest();
    source.open();
    connection.close();
    expect(source.closeCalls).toBe(1);
  });

  it('ignores events and errors that arrive after close()', () => {
    const { connection, onOrderEvent, onPoll } = setup();
    const source = latest();
    source.open();
    connection.close();
    source.emit('order', { order_id: 'o1', status: 'x' });
    source.fail();
    source.open();
    expect(onOrderEvent).not.toHaveBeenCalled();
    expect(onPoll).not.toHaveBeenCalled();
    expect(connection.getState()).toBe('closed');
  });

  it('close() is safe to call twice and reports closed once', () => {
    const { connection, states } = setup();
    connection.close();
    expect(() => connection.close()).not.toThrow();
    expect(states.filter((s) => s === 'closed')).toHaveLength(1);
  });

  it('leaves no timers behind', () => {
    const { connection } = setup();
    latest().fail(true);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not poll after close even if a poll timer was due', () => {
    const { connection, onPoll } = setup();
    latest().fail();
    const polls = onPoll.mock.calls.length;
    vi.advanceTimersByTime(POLL_INTERVAL_MS - 1);
    connection.close();
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    expect(onPoll.mock.calls.length).toBe(polls);
  });
});

const order = (overrides: Partial<Order> = {}): Order => ({
  id: 'o1',
  status: 'ordering',
  amount_usdc: '10',
  payment_asset: 'USDC',
  error: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:10Z',
  stellar_txid: null,
  card_brand: null,
  api_key_id: 'k1',
  api_key_label: 'Agent',
  ...overrides,
});
const parse = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

describe('mergeLiveStatuses', () => {
  it('applies a pushed status to its order', () => {
    const { orders, remaining } = mergeLiveStatuses(
      [order()],
      { o1: { status: 'delivered', updatedAt: '2026-01-01T00:00:20Z' } },
      parse,
    );
    expect(orders[0]).toMatchObject({ status: 'delivered', updated_at: '2026-01-01T00:00:20Z' });
    expect(remaining).toEqual({ o1: { status: 'delivered', updatedAt: '2026-01-01T00:00:20Z' } });
  });

  it('leaves other orders untouched, and keeps their identity', () => {
    const other = order({ id: 'o2' });
    const { orders } = mergeLiveStatuses(
      [order(), other],
      { o1: { status: 'delivered', updatedAt: null } },
      parse,
    );
    expect(orders[1]).toBe(other);
  });

  it('drops an override once the fetched order has the same status', () => {
    const { orders, remaining } = mergeLiveStatuses(
      [order({ status: 'delivered' })],
      { o1: { status: 'delivered', updatedAt: '2026-01-01T00:00:20Z' } },
      parse,
    );
    expect(orders[0]?.status).toBe('delivered');
    expect(remaining).toEqual({});
  });

  it('prefers a fetched order that is newer than the pushed event', () => {
    const { orders, remaining } = mergeLiveStatuses(
      [order({ status: 'refunded', updated_at: '2026-01-01T00:05:00Z' })],
      { o1: { status: 'delivered', updatedAt: '2026-01-01T00:00:20Z' } },
      parse,
    );
    expect(orders[0]?.status).toBe('refunded');
    expect(remaining).toEqual({});
  });

  it('applies the event when the fetched order is older', () => {
    const { orders } = mergeLiveStatuses(
      [order({ updated_at: '2026-01-01T00:00:00Z' })],
      { o1: { status: 'delivered', updatedAt: '2026-01-01T00:00:20Z' } },
      parse,
    );
    expect(orders[0]?.status).toBe('delivered');
  });

  it('applies the event when timestamps cannot be compared', () => {
    const { orders } = mergeLiveStatuses(
      [order({ updated_at: 'garbage' })],
      { o1: { status: 'delivered', updatedAt: null } },
      parse,
    );
    expect(orders[0]?.status).toBe('delivered');
    expect(orders[0]?.updated_at).toBe('garbage');
  });

  it('ignores an override for an order that is not in the list, and drops it', () => {
    const { orders, remaining } = mergeLiveStatuses(
      [order()],
      { ghost: { status: 'delivered', updatedAt: null } },
      parse,
    );
    expect(orders).toHaveLength(1);
    expect(remaining).toEqual({});
  });

  it('does not mutate its inputs', () => {
    const orders = [order()];
    const overrides = { o1: { status: 'delivered', updatedAt: null } };
    const before = JSON.stringify({ orders, overrides });
    mergeLiveStatuses(orders, overrides, parse);
    expect(JSON.stringify({ orders, overrides })).toBe(before);
  });

  it('returns an empty result for no orders', () => {
    expect(mergeLiveStatuses([], { o1: { status: 'x', updatedAt: null } }, parse)).toEqual({
      orders: [],
      remaining: {},
    });
  });
});

describe('changedStatusIds / snapshotStatuses', () => {
  it('lists orders whose status changed', () => {
    const before = snapshotStatuses([
      order({ id: 'a', status: 'ordering' }),
      order({ id: 'b', status: 'failed' }),
    ]);
    const next = [order({ id: 'a', status: 'delivered' }), order({ id: 'b', status: 'failed' })];
    expect(changedStatusIds(before, next)).toEqual(['a']);
  });

  it('does not flash new rows', () => {
    const before = snapshotStatuses([order({ id: 'a' })]);
    expect(changedStatusIds(before, [order({ id: 'a' }), order({ id: 'new' })])).toEqual([]);
  });

  it('does not flash rows that disappeared or stayed the same', () => {
    const before = snapshotStatuses([order({ id: 'a' }), order({ id: 'b' })]);
    expect(changedStatusIds(before, [order({ id: 'a' })])).toEqual([]);
  });

  it('reports several changes at once', () => {
    const before = snapshotStatuses([
      order({ id: 'a', status: 'x' }),
      order({ id: 'b', status: 'y' }),
    ]);
    expect(
      changedStatusIds(before, [order({ id: 'a', status: 'z' }), order({ id: 'b', status: 'w' })]),
    ).toEqual(['a', 'b']);
  });

  it('builds a snapshot keyed by id', () => {
    expect(Array.from(snapshotStatuses([order({ id: 'a', status: 'x' })]))).toEqual([['a', 'x']]);
  });
});
