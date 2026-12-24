// Live order status updates (#859), framework-free so the connection
// handling and the fallback can be unit tested with a fake EventSource.
//
// The backend pushes `event: order` messages on the dashboard stream
// (GET /dashboard/stream, reached through the admin proxy). This module:
//
//   1. connects an EventSource when started,
//   2. hands each valid order event to `onOrderEvent`,
//   3. on an error falls back to polling every 5 seconds (and polls once
//      right away to catch anything missed while disconnected),
//   4. keeps trying to restore the stream, and stops polling the moment it
//      is back,
//   5. closes everything and ignores late events when `close()` is called.

import type { Order } from '../_lib/types';

export const POLL_INTERVAL_MS = 5_000;
/** How long to wait before opening a fresh EventSource after a fatal error. */
export const RECONNECT_DELAY_MS = 15_000;

export type LiveConnectionState = 'connecting' | 'live' | 'polling' | 'closed';

export interface OrderStatusEvent {
  orderId: string;
  status: string;
  updatedAt: string | null;
}

/** The slice of EventSource this module uses. */
export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
}

/** EventSource.CLOSED. The constant is not available outside the browser. */
const READY_STATE_CLOSED = 2;

const MAX_FIELD_LENGTH = 200;

/** Validates one stream message. Anything malformed is dropped, never thrown on. */
export function parseOrderEvent(data: unknown): OrderStatusEvent | null {
  let value: unknown = data;
  if (typeof data === 'string') {
    if (data.length > 10_000) return null;
    try {
      value = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const orderId = record.order_id;
  const status = record.status;
  if (typeof orderId !== 'string' || orderId.length === 0 || orderId.length > MAX_FIELD_LENGTH)
    return null;
  if (typeof status !== 'string' || status.length === 0 || status.length > MAX_FIELD_LENGTH)
    return null;
  const updatedAt = typeof record.updated_at === 'string' ? record.updated_at : null;
  return { orderId, status, updatedAt };
}

export interface LiveOrdersOptions {
  url: string;
  createEventSource: (url: string) => EventSourceLike;
  onOrderEvent: (event: OrderStatusEvent) => void;
  /** Refetch the orders. Called every `pollIntervalMs` while the stream is down. */
  onPoll: () => void | Promise<void>;
  onStateChange?: (state: LiveConnectionState) => void;
  pollIntervalMs?: number;
  reconnectDelayMs?: number;
}

export interface LiveOrdersConnection {
  close(): void;
  getState(): LiveConnectionState;
}

export function connectLiveOrders(options: LiveOrdersOptions): LiveOrdersConnection {
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;

  let state: LiveConnectionState = 'connecting';
  let source: EventSourceLike | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let polling = false; // a poll call is in flight
  let closed = false;

  function setState(next: LiveConnectionState) {
    if (state === next) return;
    state = next;
    options.onStateChange?.(next);
  }

  async function poll() {
    // Never stack polls: a slow response must not queue up requests.
    if (polling || closed) return;
    polling = true;
    try {
      await options.onPoll();
    } catch {
      // A failed poll is retried on the next tick.
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (pollTimer !== null || closed) return;
    void poll(); // catch up on anything missed while disconnected
    pollTimer = setInterval(() => void poll(), pollIntervalMs);
  }

  function stopPolling() {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  }

  function clearReconnect() {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function detach() {
    if (!source) return;
    source.onopen = null;
    source.onerror = null;
    try {
      source.close();
    } catch {
      // already closed
    }
    source = null;
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null || closed) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, reconnectDelayMs);
  }

  function fallBack() {
    if (closed) return;
    setState('polling');
    startPolling();
  }

  function open() {
    if (closed) return;
    detach();
    let created: EventSourceLike;
    try {
      created = options.createEventSource(options.url);
    } catch {
      // EventSource unavailable or blocked: polling is the whole story.
      fallBack();
      scheduleReconnect();
      return;
    }
    source = created;

    created.onopen = () => {
      if (closed || source !== created) return;
      stopPolling();
      clearReconnect();
      setState('live');
    };

    created.addEventListener('order', (event) => {
      if (closed || source !== created) return;
      const parsed = parseOrderEvent(event.data);
      if (parsed) options.onOrderEvent(parsed);
    });

    created.onerror = () => {
      if (closed || source !== created) return;
      fallBack();
      // CLOSED means the browser gave up (for example a 401 or 429). While
      // CONNECTING it retries on its own, so only a dead source is replaced.
      if (created.readyState === READY_STATE_CLOSED) {
        detach();
        scheduleReconnect();
      }
    };
  }

  open();

  return {
    close() {
      if (closed) return;
      closed = true;
      detach();
      stopPolling();
      clearReconnect();
      setState('closed');
    },
    getState: () => state,
  };
}

// ── Merging pushed statuses into the fetched list ───────────────────────────

export interface StatusOverride {
  status: string;
  updatedAt: string | null;
}

/**
 * Applies pushed status changes on top of the fetched orders, so a row
 * updates the instant an event arrives instead of waiting for the refetch.
 * An override stops applying once the fetched row has caught up (same status)
 * or is newer than the event, and `remaining` has those dropped so the map
 * cannot grow forever.
 */
export function mergeLiveStatuses(
  orders: readonly Order[],
  overrides: Readonly<Record<string, StatusOverride>>,
  parse: (iso: string | null | undefined) => number,
): { orders: Order[]; remaining: Record<string, StatusOverride> } {
  const remaining: Record<string, StatusOverride> = {};
  const merged = orders.map((order) => {
    const override = overrides[order.id];
    if (!override) return order;
    const fetchedAt = parse(order.updated_at);
    const pushedAt = parse(override.updatedAt);
    const fetchedIsNewer =
      Number.isFinite(fetchedAt) && Number.isFinite(pushedAt) && fetchedAt > pushedAt;
    if (order.status === override.status || fetchedIsNewer) return order;
    remaining[order.id] = override;
    return {
      ...order,
      status: override.status,
      updated_at: override.updatedAt ?? order.updated_at,
    };
  });
  return { orders: merged, remaining };
}

/**
 * Ids whose status differs from the previous snapshot. Orders that were not
 * in the previous snapshot are new rows, not changes, and do not flash.
 */
export function changedStatusIds(
  previous: ReadonlyMap<string, string>,
  orders: readonly Order[],
): string[] {
  const changed: string[] = [];
  for (const order of orders) {
    const before = previous.get(order.id);
    if (before !== undefined && before !== order.status) changed.push(order.id);
  }
  return changed;
}

export function snapshotStatuses(orders: readonly Order[]): Map<string, string> {
  return new Map(orders.map((o) => [o.id, o.status]));
}
