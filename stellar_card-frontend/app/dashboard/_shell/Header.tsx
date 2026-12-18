// Top bar: global search, live indicator, notifications bell, theme
// toggle, avatar with dropdown. Most controls are stubs wired to the
// DashboardProvider or local state; full behavior lands in Phase 1
// polish pass.

'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useDashboard } from '../_lib/DashboardProvider';
import { ThemeToggle } from '../../components/ThemeToggle';
import { NotificationBell } from './NotificationBell';
import { logout } from '../_lib/api';
import { GlobalSearch } from './GlobalSearch';

export function Header({ onMenuToggle }: { onMenuToggle?: () => void }) {
  const { user, info } = useDashboard();
  const router = useRouter();
  const [avatarOpen, setAvatarOpen] = useState(false);

  async function handleLogout() {
    await logout();
    router.push('/');
  }

  const isPlatformOwner = !!user?.is_platform_owner;
  // Regular users should never see the platform-level "frozen" state —
  // that's a stellar_card operator concern (the tenant circuit breaker).
  // Non-owners always see "Live" as long as they can load the page;
  // if the API is really down, the dashboard wouldn't render at all.
  const systemHealthy = isPlatformOwner ? (info ? !info.frozen : true) : true;

  return (
    <header
      className="dashboard-header"
      style={{
        height: 52,
        display: 'flex',
        alignItems: 'center',
        gap: '0.75rem',
        padding: '0 1rem',
        borderBottom: '1px solid var(--border)',
        background: 'var(--bg)',
        position: 'sticky',
        top: 0,
        zIndex: 20,
      }}
    >
      {/* Mobile nav toggle — hidden on desktop, visible on small screens */}
      {onMenuToggle && (
        <button
          onClick={onMenuToggle}
          aria-label="Toggle navigation"
          className="dashboard-header-menu-btn"
          style={{
            width: 32,
            height: 32,
            display: 'none',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'transparent',
            border: '1px solid var(--border)',
            borderRadius: 6,
            color: 'var(--fg-muted)',
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
            <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}

      <div style={{ flex: 1, minWidth: 0, maxWidth: 320 }}>
        <GlobalSearch />
      </div>

      <div style={{ flex: 1 }} />

      {/* Live indicator. Non-owners always see "Live"; platform owners
          see "Frozen" when the fulfillment circuit breaker trips. */}
      <div
        className="dashboard-header-live"
        title={systemHealthy ? (isPlatformOwner ? 'Live — mainnet' : 'Live') : 'Fulfillment frozen'}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '0.4rem',
          padding: '0.25rem 0.55rem',
          border: `1px solid ${systemHealthy ? 'var(--green-border)' : 'var(--red-border)'}`,
          background: systemHealthy ? 'var(--green-muted)' : 'var(--red-muted)',
          borderRadius: 999,
          fontSize: '0.7rem',
          fontFamily: 'var(--font-mono)',
          color: systemHealthy ? 'var(--green)' : 'var(--red)',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
      >
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: systemHealthy ? 'var(--green)' : 'var(--red)',
            animation: systemHealthy ? 'pulse 2s ease-in-out infinite' : undefined,
          }}
        />
        {systemHealthy ? 'Live' : 'Frozen'}
      </div>

      <ThemeToggle className="dashboard-header-theme" />

      <NotificationBell />

      {/* Avatar / menu */}
      <div style={{ position: 'relative', flexShrink: 0 }}>
        <button
          onClick={() => setAvatarOpen((v) => !v)}
          aria-label={user?.email ? `Account menu for ${user.email}` : 'Account menu'}
          aria-haspopup="true"
          aria-expanded={avatarOpen}
          style={{
            width: 32,
            height: 32,
            borderRadius: '50%',
            background: 'var(--green-muted)',
            border: '1px solid var(--green-border)',
            color: 'var(--green)',
            fontSize: '0.72rem',
            fontWeight: 700,
            fontFamily: 'var(--font-mono)',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {user?.email?.[0]?.toUpperCase() || '?'}
        </button>
        {avatarOpen && (
          <div
            style={{
              position: 'absolute',
              top: 40,
              right: 0,
              minWidth: 200,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              boxShadow: 'var(--shadow-card)',
              padding: '0.35rem',
              zIndex: 30,
            }}
          >
            <div
              style={{
                padding: '0.55rem 0.7rem',
                fontSize: '0.72rem',
                color: 'var(--fg-dim)',
                borderBottom: '1px solid var(--border)',
                marginBottom: '0.25rem',
              }}
            >
              {user?.email || 'signed out'}
            </div>
            <button
              onClick={handleLogout}
              style={{
                width: '100%',
                textAlign: 'left',
                padding: '0.5rem 0.7rem',
                background: 'transparent',
                border: 'none',
                color: 'var(--fg)',
                fontSize: '0.75rem',
                cursor: 'pointer',
                borderRadius: 4,
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </div>
      <style>{`
        @media (max-width: 768px) {
          .dashboard-header-menu-btn { display: inline-flex !important; }
          .dashboard-header-live { display: none; }
          .dashboard-header-theme { display: none; }
        }
      `}</style>
    </header>
  );
}
