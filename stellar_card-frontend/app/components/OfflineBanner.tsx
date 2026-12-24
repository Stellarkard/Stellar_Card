'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';

const RECONNECTED_MS = 4000;

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** Browser connectivity. Assumed online while rendering on the server. */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );
}

/** The banner text for a connectivity state, or null when nothing should show. */
export function offlineBannerMessage(online: boolean, wasOffline: boolean): string | null {
  if (!online) return 'You are offline. Changes cannot be sent until you reconnect.';
  return wasOffline ? 'You are back online.' : null;
}

/**
 * Non-intrusive warning while the browser is offline, followed by a short
 * confirmation once the connection returns (#854).
 */
export function OfflineBanner() {
  const online = useOnlineStatus();
  const [wasOffline, setWasOffline] = useState(false);

  if (!online && !wasOffline) setWasOffline(true);

  useEffect(() => {
    if (!online || !wasOffline) return;
    const timer = setTimeout(() => setWasOffline(false), RECONNECTED_MS);
    return () => clearTimeout(timer);
  }, [online, wasOffline]);

  const message = offlineBannerMessage(online, wasOffline);
  if (!message) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        bottom: 16,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        maxWidth: 'calc(100vw - 32px)',
        padding: '10px 16px',
        borderRadius: 8,
        fontSize: 14,
        color: '#fff',
        background: online ? '#166534' : '#92400e',
      }}
    >
      {message}
    </div>
  );
}
