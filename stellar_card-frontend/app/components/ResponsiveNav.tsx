// Responsive navigation. Three variants:
//   horizontal  below 768px: a fixed top bar with a hamburger that opens a panel;
//               at 768px and up: an inline row of links.
//   vertical    a stacked list, always visible.
//   sidebar     a column for the sidebar, sticky on desktop. Keyboard arrows are off.
// Viewport rules (issue #851): the mobile bar is fixed with a backdrop blur, a
// spacer keeps content from sitting under it, and labels truncate so a 375px
// screen has no horizontal scroll.

'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { isActivePath } from './navigationConfig';

export interface NavItem {
  href: string;
  label: string;
  icon?: ReactNode;
  description?: string;
}

export interface ResponsiveNavProps {
  items: NavItem[];
  className?: string;
  onNavigate?: (href: string) => void;
  variant?: 'horizontal' | 'vertical' | 'sidebar';
  /** Enable keyboard navigation (arrow keys, Home, End, Escape). Ignored for sidebar. */
  enableKeyboardNav?: boolean;
}

export function ResponsiveNav({
  items,
  className,
  onNavigate,
  variant = 'horizontal',
  enableKeyboardNav = true,
}: ResponsiveNavProps) {
  const pathname = usePathname() || '';
  const [mobileOpen, setMobileOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const menuRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLAnchorElement | null)[]>([]);
  const panelId = useId();
  const keyboardOn = enableKeyboardNav && variant !== 'sidebar';

  // Close the mobile panel when the route changes. Adjusting state during
  // render, rather than in an effect, avoids an extra paint with the old panel open.
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    setMobileOpen(false);
    setFocusedIndex(null);
  }

  // Lock page scroll while the mobile panel is open.
  useEffect(() => {
    if (variant !== 'horizontal' || !mobileOpen) return;
    const htmlOverflow = document.documentElement.style.overflow;
    const bodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    return () => {
      document.documentElement.style.overflow = htmlOverflow;
      document.body.style.overflow = bodyOverflow;
    };
  }, [mobileOpen, variant]);

  // Close on a press outside the bar and panel.
  useEffect(() => {
    if (!mobileOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (menuRef.current?.contains(e.target as Node)) return;
      setMobileOpen(false);
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [mobileOpen]);

  // Move DOM focus to the item the keyboard landed on.
  useEffect(() => {
    if (focusedIndex !== null) itemRefs.current[focusedIndex]?.focus();
  }, [focusedIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (!keyboardOn) return;
      const last = items.length - 1;
      switch (e.key) {
        case 'Escape':
          if (variant === 'horizontal') {
            setMobileOpen(false);
            toggleRef.current?.focus();
          }
          break;
        case 'ArrowDown':
        case 'ArrowRight':
          e.preventDefault();
          setFocusedIndex((prev) => (prev === null ? 0 : Math.min(prev + 1, last)));
          break;
        case 'ArrowUp':
        case 'ArrowLeft':
          e.preventDefault();
          setFocusedIndex((prev) => (prev === null ? last : Math.max(prev - 1, 0)));
          break;
        case 'Home':
          e.preventDefault();
          setFocusedIndex(0);
          break;
        case 'End':
          e.preventDefault();
          setFocusedIndex(last);
          break;
      }
    },
    [keyboardOn, items.length, variant],
  );

  const isActive = (href: string) => isActivePath(pathname, href);

  const handleNavClick = (href: string) => {
    onNavigate?.(href);
    setMobileOpen(false);
    setFocusedIndex(null);
  };

  const navContent = (
    <div className="responsive-nav-content" onKeyDown={handleKeyDown}>
      {items.map((item, index) => (
        <Link
          key={item.href}
          href={item.href}
          ref={(el) => {
            itemRefs.current[index] = el;
          }}
          className="responsive-nav-item"
          data-active={isActive(item.href) || undefined}
          aria-current={isActive(item.href) ? 'page' : undefined}
          onClick={() => handleNavClick(item.href)}
        >
          {item.icon && <span className="responsive-nav-icon">{item.icon}</span>}
          <span className="responsive-nav-text">
            <span className="responsive-nav-label">{item.label}</span>
            {item.description && <span className="responsive-nav-description">{item.description}</span>}
          </span>
        </Link>
      ))}
    </div>
  );

  const label = variant === 'sidebar' ? 'Sidebar navigation' : 'Main navigation';

  return (
    <nav
      ref={menuRef}
      role="navigation"
      aria-label={label}
      className={`responsive-nav responsive-nav-${variant} ${className || ''}`}
    >
      {variant === 'horizontal' && (
        <>
          <div className="responsive-nav-bar">
            <button
              ref={toggleRef}
              type="button"
              className="responsive-nav-toggle"
              aria-label="Menu"
              aria-expanded={mobileOpen}
              aria-controls={panelId}
              onClick={() => setMobileOpen((open) => !open)}
            >
              <span className="responsive-nav-toggle-line" />
              <span className="responsive-nav-toggle-line" />
              <span className="responsive-nav-toggle-line" />
            </button>
          </div>
          <div className="responsive-nav-spacer" aria-hidden="true" />
        </>
      )}
      <div id={panelId} className="responsive-nav-panel" data-open={mobileOpen || undefined}>
        {navContent}
      </div>
      <style>{`
        .responsive-nav-toggle-line { transition: transform 200ms ease, opacity 200ms ease; }
        .responsive-nav-toggle[aria-expanded="true"] .responsive-nav-toggle-line:nth-child(1) { transform: translateY(6px) rotate(45deg); }
        .responsive-nav-toggle[aria-expanded="true"] .responsive-nav-toggle-line:nth-child(2) { opacity: 0; }
        .responsive-nav-toggle[aria-expanded="true"] .responsive-nav-toggle-line:nth-child(3) { transform: translateY(-6px) rotate(-45deg); }

        .responsive-nav-horizontal .responsive-nav-bar { display: none; }
        .responsive-nav-horizontal .responsive-nav-spacer { display: none; }
        .responsive-nav-horizontal .responsive-nav-panel { display: none; }
        .responsive-nav-horizontal .responsive-nav-panel[data-open] { display: block; }

        .responsive-nav-horizontal .responsive-nav-item,
        .responsive-nav-horizontal .responsive-nav-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

        @media (max-width: 767px) {
          .responsive-nav-horizontal { max-width: 100%; overflow-x: hidden; }
          .responsive-nav-horizontal .responsive-nav-bar {
            display: flex; align-items: center; justify-content: flex-end;
            position: fixed; top: 0; left: 0; right: 0; z-index: 80; height: 56px;
            padding: 0 1rem; box-sizing: border-box;
            background: color-mix(in srgb, var(--bg) 85%, transparent);
            -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
            border-bottom: 1px solid var(--border);
          }
          .responsive-nav-horizontal .responsive-nav-spacer { display: block; height: 56px; }
          .responsive-nav-horizontal .responsive-nav-panel[data-open] {
            position: fixed; top: 56px; left: 0; right: 0; bottom: 0; z-index: 79;
            background: var(--bg); overflow-y: auto; padding: 0.5rem; box-sizing: border-box;
          }
          .responsive-nav-toggle {
            display: inline-flex; flex-direction: column; justify-content: center; gap: 4px;
            width: 40px; height: 40px; padding: 0; border: 1px solid var(--border);
            border-radius: 6px; background: transparent; color: var(--fg); cursor: pointer;
          }
          .responsive-nav-toggle-line { display: block; width: 16px; height: 2px; margin: 0 auto; background: currentColor; }
        }

        @media (min-width: 768px) {
          .responsive-nav-horizontal .responsive-nav-panel { display: block; }
          .responsive-nav-horizontal .responsive-nav-content { display: flex; flex-direction: row; gap: 0.25rem; }
        }

        .responsive-nav-vertical .responsive-nav-content { display: flex; flex-direction: column; gap: 0.25rem; }

        .responsive-nav-sidebar { width: 100%; }
        .responsive-nav-sidebar .responsive-nav-content { display: flex; flex-direction: column; gap: 0.25rem; }
        .responsive-nav-sidebar .responsive-nav-item {
          display: flex; align-items: center; gap: 0.75rem; margin: 0 0.5rem;
          padding: 0.6rem 1rem; border-radius: 6px; color: var(--fg-muted);
          font-size: 0.875rem; text-decoration: none;
          transition: background 0.2s var(--ease-out), color 0.2s var(--ease-out);
        }
        .responsive-nav-sidebar .responsive-nav-item:hover,
        .responsive-nav-sidebar .responsive-nav-item:focus-visible { background: var(--surface-hover); color: var(--fg); outline: none; }
        .responsive-nav-sidebar .responsive-nav-item[data-active] { background: var(--green-muted); color: var(--green); }
        @media (min-width: 768px) {
          .responsive-nav-sidebar {
            width: 240px; position: sticky; top: 64px; height: calc(100vh - 64px);
            overflow-y: auto; border-right: 1px solid var(--border); padding: 1rem 0;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          .responsive-nav-toggle-line { transition: none; }
          .responsive-nav-item, .responsive-nav-sidebar .responsive-nav-item { transition: none; }
        }
      `}</style>
    </nav>
  );
}
