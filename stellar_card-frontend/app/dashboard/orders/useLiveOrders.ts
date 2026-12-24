// Live orders for the Orders page (#859). Wraps the framework-free
// connection manager in liveStatus.ts: opens the stream on mount, patches
// statuses the moment events arrive, flashes the badge of any row whose
// status changed, falls back to 5 second polling when the stream is down,
// and closes everything on unmount.

'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { API_BASE, type Order } from '../_lib/types';
import { useDashboard } from '../_lib/DashboardProvider';
import { parseTimestamp } from '../_lib/format';
import {
  changedStatusIds,
  connectLiveOrders,
  mergeLiveStatuses,
  snapshotStatuses,
  type EventSourceLike,
  type LiveConnectionState,
  type StatusOverride,
} from './liveStatus';

/** How long a changed badge keeps its pulse. */
export const FLASH_DURATION_MS = 1_600;

export const ORDERS_STREAM_URL = `${API_BASE}/dashboard/stream`;

export function useLiveOrders() {
  const { orders: fetched, refresh } = useDashboard();
  const [overrides, setOverrides] = useState<Record<string, StatusOverride>>({});
  const [connection, setConnection] = useState<LiveConnectionState>('connecting');
  const [flashes, setFlashes] = useState<Record<string, number>>({});

  // Connect on mount; clean up on unmount so no EventSource, interval or
  // timer outlives the page.
  useEffect(() => {
    const connectionHandle = connectLiveOrders({
      url: ORDERS_STREAM_URL,
      createEventSource: (url) => new EventSource(url) as unknown as EventSourceLike,
      onOrderEvent: (event) =>
        setOverrides((prev) => ({
          ...prev,
          [event.orderId]: { status: event.status, updatedAt: event.updatedAt },
        })),
      onPoll: refresh,
      onStateChange: setConnection,
    });
    return () => connectionHandle.close();
  }, [refresh]);

  const { orders, remaining } = useMemo(
    () => mergeLiveStatuses(fetched, overrides, parseTimestamp),
    [fetched, overrides],
  );

  // Forget overrides the fetched data has caught up with.
  useEffect(() => {
    if (Object.keys(remaining).length !== Object.keys(overrides).length) setOverrides(remaining);
  }, [remaining, overrides]);

  // Flash the badge of every order whose status changed since the last render.
  const previous = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = snapshotStatuses(orders);
    if (before === null) return; // first render: nothing "changed"
    const changed = changedStatusIds(before, orders);
    if (changed.length === 0) return;
    setFlashes((prev) => {
      const next = { ...prev };
      for (const id of changed) next[id] = (next[id] ?? 0) + 1;
      return next;
    });
    const timer = setTimeout(() => {
      setFlashes((prev) => {
        const next = { ...prev };
        for (const id of changed) delete next[id];
        return next;
      });
    }, FLASH_DURATION_MS);
    return () => clearTimeout(timer);
  }, [orders]);

  return { orders, connection, flashes };
}

export type { Order };
