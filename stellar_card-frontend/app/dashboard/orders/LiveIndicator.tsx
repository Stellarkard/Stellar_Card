// Small "Live" / "Polling" badge for the Orders page (#859), so an operator
// can tell whether updates are pushed or fetched every 5 seconds.

import type { LiveConnectionState } from './liveStatus';

const COPY: Record<LiveConnectionState, { label: string; detail: string; color: string }> = {
  connecting: {
    label: 'Connecting…',
    detail: 'Opening the live update stream',
    color: 'var(--fg-dim)',
  },
  live: { label: 'Live', detail: 'Order updates arrive instantly', color: 'var(--green)' },
  polling: {
    label: 'Polling every 5s',
    detail: 'The live stream is unavailable, so orders refresh every 5 seconds',
    color: 'var(--yellow)',
  },
  closed: { label: 'Paused', detail: 'Live updates are stopped', color: 'var(--fg-dim)' },
};

export function LiveIndicator({ state }: { state: LiveConnectionState }) {
  const { label, detail, color } = COPY[state];
  return (
    <span
      role="status"
      aria-live="polite"
      title={detail}
      data-state={state}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: '0.72rem',
        color: 'var(--fg-dim)',
        whiteSpace: 'nowrap',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: color,
          display: 'inline-block',
        }}
      />
      {label}
    </span>
  );
}
