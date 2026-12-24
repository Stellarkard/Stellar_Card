// Header notification bell (issue #850). Shows approvals and recent alert
// firings in one list, with an unread counter, "Mark all as read", "Clear",
// and a link to the full alerts page. Firings are polled, so the counter
// updates without a reload.

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useDashboard } from '../_lib/DashboardProvider';
import { fetchAlertFirings } from '../_lib/api';
import { usePermissions } from '../_lib/usePermissions';
import type { AlertFiring } from '../_lib/types';
import {
  CLEARED_STORAGE_KEY,
  READ_STORAGE_KEY,
  buildNotifications,
  mergeIds,
  parseIdList,
  unreadCount,
  visibleNotifications,
  type NotificationItem,
  type NotificationSeverity,
} from '../_lib/notifications';

const POLL_MS = 60_000;

const SEVERITY_LABEL: Record<NotificationSeverity, string> = {
  info: 'Info',
  warning: 'Warning',
  critical: 'Critical',
};

const SEVERITY_COLOR: Record<NotificationSeverity, string> = {
  info: 'var(--fg-dim)',
  warning: 'var(--yellow)',
  critical: 'var(--red)',
};

export function NotificationBell() {
  const { approvals } = useDashboard();
  const perms = usePermissions();
  const canReadAlerts = perms.can('alert:read');
  const [firings, setFirings] = useState<AlertFiring[]>([]);
  // Read and cleared state load from localStorage on the client only. On the
  // server both are empty, and no approvals or firings exist there either, so
  // the rendered count matches during hydration.
  const [read, setRead] = useState<string[]>(() =>
    typeof window === 'undefined' ? [] : parseIdList(window.localStorage.getItem(READ_STORAGE_KEY)),
  );
  const [cleared, setCleared] = useState<string[]>(() =>
    typeof window === 'undefined'
      ? []
      : parseIdList(window.localStorage.getItem(CLEARED_STORAGE_KEY)),
  );
  const [open, setOpen] = useState(false);

  // Poll alert firings. Users without alert:read never call the endpoint.
  // A failed poll keeps the last good list.
  useEffect(() => {
    if (!canReadAlerts) return;
    let active = true;
    const load = () =>
      fetchAlertFirings(20)
        .then((r) => {
          if (active) setFirings(r.firings);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [canReadAlerts]);

  const all = buildNotifications(approvals, firings);
  const clearedSet = new Set(cleared);
  const readSet = new Set(read);
  const visible: NotificationItem[] = visibleNotifications(all, clearedSet);
  const unread = unreadCount(visible, readSet);

  function persist(key: string, next: string[]) {
    window.localStorage.setItem(key, JSON.stringify(next));
  }

  function markAllRead() {
    const next = mergeIds(read, visible.map((i) => i.key));
    setRead(next);
    persist(READ_STORAGE_KEY, next);
  }

  function clearAll() {
    const next = mergeIds(cleared, visible.map((i) => i.key));
    setCleared(next);
    persist(CLEARED_STORAGE_KEY, next);
  }

  return (
    <div style={{ position: 'relative', flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={unread ? `${unread} unread notifications` : 'Notifications'}
        aria-label={unread ? `Notifications — ${unread} unread` : 'Notifications'}
        aria-haspopup="true"
        aria-expanded={open}
        style={{
          position: 'relative',
          width: 32,
          height: 32,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: open ? 'var(--surface-hover)' : 'transparent',
          border: '1px solid var(--border)',
          borderRadius: 6,
          color: 'var(--fg-muted)',
          cursor: 'pointer',
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {unread > 0 && (
          <span
            aria-hidden
            style={{
              position: 'absolute',
              top: -4,
              right: -4,
              minWidth: 14,
              height: 14,
              padding: '0 3px',
              borderRadius: 7,
              background: 'var(--red)',
              color: '#000',
              fontSize: '0.58rem',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontFamily: 'var(--font-mono)',
            }}
          >
            {unread}
          </span>
        )}
      </button>

      {open && (
        <>
          {/* Invisible click-catcher to dismiss the tray on outside click */}
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 25 }} />
          <div
            role="menu"
            aria-label="Notifications"
            style={{
              position: 'absolute',
              top: 40,
              right: 0,
              width: 320,
              maxWidth: 'calc(100vw - 1rem)',
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 10,
              boxShadow: 'var(--shadow-float)',
              zIndex: 30,
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                padding: '0.7rem 0.85rem',
                borderBottom: '1px solid var(--border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
              }}
            >
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.64rem', fontWeight: 600, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--fg-dim)' }}>
                Notifications
              </div>
              {visible.length > 0 && (
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button type="button" onClick={markAllRead} disabled={unread === 0} style={actionButtonStyle}>
                    Mark all as read
                  </button>
                  <button type="button" onClick={clearAll} style={actionButtonStyle}>
                    Clear
                  </button>
                </div>
              )}
            </div>

            {visible.length === 0 ? (
              <div style={{ padding: '2rem 1rem', textAlign: 'center', fontSize: '0.82rem', color: 'var(--fg)' }}>
                No new notifications
              </div>
            ) : (
              <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                {visible.slice(0, 10).map((item) => {
                  const isRead = readSet.has(item.key);
                  return (
                    <Link
                      key={item.key}
                      href={item.href}
                      role="menuitem"
                      onClick={() => setOpen(false)}
                      style={{
                        display: 'block',
                        padding: '0.7rem 0.85rem',
                        borderBottom: '1px solid var(--border)',
                        textDecoration: 'none',
                        color: 'var(--fg)',
                        opacity: isRead ? 0.6 : 1,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.2rem' }}>
                        <span
                          aria-label={`Severity: ${SEVERITY_LABEL[item.severity]}`}
                          style={{ width: 7, height: 7, borderRadius: '50%', background: SEVERITY_COLOR[item.severity], flexShrink: 0 }}
                        />
                        <span style={{ fontSize: '0.78rem', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.title}
                        </span>
                      </div>
                      {item.detail && (
                        <div style={{ fontSize: '0.7rem', color: 'var(--fg-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.detail}
                        </div>
                      )}
                    </Link>
                  );
                })}
              </div>
            )}

            <Link
              href="/dashboard/alerts"
              onClick={() => setOpen(false)}
              style={{
                display: 'block',
                padding: '0.7rem 0.85rem',
                borderTop: '1px solid var(--border)',
                textAlign: 'center',
                fontSize: '0.72rem',
                fontFamily: 'var(--font-mono)',
                color: 'var(--fg-muted)',
                textDecoration: 'none',
                letterSpacing: '0.04em',
              }}
            >
              View all alerts →
            </Link>
          </div>
        </>
      )}
    </div>
  );
}

const actionButtonStyle = {
  background: 'transparent',
  border: 'none',
  padding: 0,
  fontSize: '0.66rem',
  fontFamily: 'var(--font-mono)',
  color: 'var(--fg-muted)',
  cursor: 'pointer',
  textDecoration: 'underline',
} as const;
