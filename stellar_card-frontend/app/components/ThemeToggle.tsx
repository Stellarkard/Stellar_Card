// Three-way theme control: dark, light, system (issue #852).
// Storage and the data-theme attribute live in app/dashboard/_ui/theme.ts.
// A pre-paint script in app/layout.tsx applies the stored theme before
// first paint, so this control does not cause a flash on load.

'use client';

import { useEffect, useState } from 'react';
import { applyTheme, loadTheme, saveTheme, type Theme } from '../dashboard/_ui/theme';

/** The order the control cycles through. */
export function nextTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : theme === 'light' ? 'system' : 'dark';
}

export function ThemeToggle({ className }: { className?: string }) {
  // Lazy initializer matches the previous Header behaviour. On a server
  // render it is 'dark', so a stored light or system theme can cause a
  // hydration warning on the label.
  const [theme, setTheme] = useState<Theme>(() =>
    typeof window === 'undefined' ? 'dark' : loadTheme(),
  );

  // Apply on every change. For 'system', also follow OS changes.
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => applyTheme('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);

  function cycle() {
    const next = nextTheme(theme);
    saveTheme(next);
    setTheme(next);
  }

  return (
    <button
      type="button"
      onClick={cycle}
      title={`Theme: ${theme}`}
      aria-label={`Switch theme (current: ${theme})`}
      className={className}
      style={{
        width: 32,
        height: 32,
        display: 'inline-flex',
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
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path
          d={
            theme === 'light'
              ? 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42'
              : theme === 'dark'
                ? 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'
                : 'M12 3v18M3 12h18'
          }
        />
      </svg>
    </button>
  );
}
