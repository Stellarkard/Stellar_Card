// Search box for the Orders table (#860): search icon on the left, a clear
// button on the right that appears once there is text. Typing is instant;
// the debouncing lives in useDebouncedSearch.

'use client';

import type { ChangeEvent, KeyboardEvent } from 'react';

interface Props {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  /** Apply the typed text immediately (Enter). */
  onSubmit?: () => void;
  placeholder?: string;
}

export function OrdersSearchInput({ value, onChange, onClear, onSubmit, placeholder }: Props) {
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && value) {
      event.preventDefault();
      onClear();
    } else if (event.key === 'Enter') {
      onSubmit?.();
    }
  };

  return (
    <div role="search" style={{ position: 'relative', width: '100%' }}>
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: 10,
          top: '50%',
          transform: 'translateY(-50%)',
          color: 'var(--fg-dim)',
          pointerEvents: 'none',
        }}
      >
        <circle cx="11" cy="11" r="7" />
        <path d="M21 21l-4.3-4.3" />
      </svg>
      <input
        type="text"
        inputMode="search"
        autoComplete="off"
        spellCheck={false}
        aria-label="Search orders"
        placeholder={placeholder ?? 'Search by order ID, agent, address, tx hash or merchant…'}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          padding: '0.5rem 2rem 0.5rem 2rem',
          fontSize: '0.8rem',
          color: 'var(--fg)',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 6,
          outline: 'none',
        }}
      />
      {value && (
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear search"
          title="Clear search"
          style={{
            position: 'absolute',
            right: 6,
            top: '50%',
            transform: 'translateY(-50%)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 22,
            height: 22,
            border: 'none',
            borderRadius: 4,
            background: 'transparent',
            color: 'var(--fg-dim)',
            cursor: 'pointer',
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      )}
    </div>
  );
}
