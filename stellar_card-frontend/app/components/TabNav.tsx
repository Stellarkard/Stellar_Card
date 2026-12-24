// Horizontal tabs for sub-sections of a dashboard page. Scrolls sideways on
// narrow screens. Two modes:
//   route mode (default)  each tab is a link to its href, and the tab for the
//                         current path is selected.
//   sync mode (syncParam) each tab is a button. The selected tab is kept in the
//                         ?<syncParam>= query string, and the page is not reloaded.
// Both follow the WAI-ARIA tabs pattern: role="tablist" and role="tab", aria-selected,
// roving tabIndex, and Left/Right/Home/End arrow keys to move focus. In sync mode,
// arrow keys also select the tab. Wrap the component in <Suspense> when you use
// syncParam on a prerendered route: useSearchParams needs it.

'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { isActivePath } from './navigationConfig';
import { stepIndex } from './navKeyboard';

export interface TabItem {
  href: string;
  label: string;
  badge?: number;
  /** Value written to the query string in sync mode. Defaults to href. */
  value?: string;
}

interface SharedProps {
  tabs: TabItem[];
  className?: string;
  /** Accessible name for the tab list. */
  label?: string;
}

export interface TabNavProps extends SharedProps {
  /** Query parameter that holds the selected tab, e.g. "tab". Enables sync mode. */
  syncParam?: string;
}

export function TabNav({ syncParam, ...rest }: TabNavProps) {
  return syncParam ? <SyncTabNav {...rest} syncParam={syncParam} /> : <RouteTabNav {...rest} />;
}

function RouteTabNav({ tabs, className, label = 'Sections' }: SharedProps) {
  const pathname = usePathname() || '';
  const selected = tabs.findIndex((t) => isActivePath(pathname, t.href));
  const refs = useRef<(HTMLAnchorElement | null)[]>([]);
  const { scrollRef, showLeftFade, showRightFade } = useScrollFades();
  // Roving tabindex: the selected tab (or the first) is the one Tab key reaches.
  const tabStop = selected >= 0 ? selected : 0;

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const current = refs.current.indexOf(e.target as HTMLAnchorElement);
    if (current < 0) return;
    const next = stepIndex(e.key, current, tabs.length, true);
    if (next === null) return;
    e.preventDefault();
    refs.current[next]?.focus();
  }

  return (
    <TabFrame className={className} showLeftFade={showLeftFade} showRightFade={showRightFade} scrollRef={scrollRef}>
      <div role="tablist" aria-label={label} onKeyDown={onKeyDown} style={listStyle}>
        {tabs.map((tab, index) => {
          const active = index === selected;
          return (
            <Link
              key={tab.href}
              href={tab.href}
              ref={(el) => {
                refs.current[index] = el;
              }}
              role="tab"
              aria-selected={active}
              tabIndex={index === tabStop ? 0 : -1}
              aria-current={active ? 'page' : undefined}
              style={tabStyle(active)}
            >
              {tab.label}
              <Badge count={tab.badge} active={active} />
            </Link>
          );
        })}
      </div>
    </TabFrame>
  );
}

function SyncTabNav({ tabs, className, label = 'Sections', syncParam }: SharedProps & { syncParam: string }) {
  const pathname = usePathname() || '';
  const searchParams = useSearchParams();
  const router = useRouter();
  const keyOf = (t: TabItem) => t.value ?? t.href;
  const requested = searchParams.get(syncParam);
  const found = tabs.findIndex((t) => keyOf(t) === requested);
  // A missing or unknown value falls back to the first tab, the same as no param.
  const selected = found >= 0 ? found : 0;
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const { scrollRef, showLeftFade, showRightFade } = useScrollFades();

  function select(index: number) {
    const tab = tabs[index];
    if (!tab) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set(syncParam, keyOf(tab));
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const current = refs.current.indexOf(e.target as HTMLButtonElement);
    if (current < 0) return;
    const next = stepIndex(e.key, current, tabs.length, true);
    if (next === null) return;
    e.preventDefault();
    refs.current[next]?.focus();
    select(next);
  }

  return (
    <TabFrame className={className} showLeftFade={showLeftFade} showRightFade={showRightFade} scrollRef={scrollRef}>
      <div role="tablist" aria-label={label} onKeyDown={onKeyDown} style={listStyle}>
        {tabs.map((tab, index) => {
          const active = index === selected;
          return (
            <button
              key={keyOf(tab)}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              ref={(el) => {
                refs.current[index] = el;
              }}
              onClick={() => select(index)}
              style={{ ...tabStyle(active), background: 'none', border: 'none', borderBottom: active ? '2px solid var(--green)' : '2px solid transparent', cursor: 'pointer' }}
            >
              {tab.label}
              <Badge count={tab.badge} active={active} />
            </button>
          );
        })}
      </div>
    </TabFrame>
  );
}

function useScrollFades() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showLeftFade, setShowLeftFade] = useState(false);
  const [showRightFade, setShowRightFade] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    function checkScroll() {
      if (!el) return;
      setShowLeftFade(el.scrollLeft > 4);
      setShowRightFade(el.scrollLeft < el.scrollWidth - el.clientWidth - 4);
    }
    checkScroll();
    el.addEventListener('scroll', checkScroll, { passive: true });
    const ro = new ResizeObserver(checkScroll);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', checkScroll);
      ro.disconnect();
    };
  }, []);

  return { scrollRef, showLeftFade, showRightFade };
}

function TabFrame({
  children,
  className,
  showLeftFade,
  showRightFade,
  scrollRef,
}: {
  children: ReactNode;
  className?: string;
  showLeftFade: boolean;
  showRightFade: boolean;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className={className} style={{ position: 'relative', borderBottom: '1px solid var(--border)' }}>
      {showLeftFade && <div className="tab-fade tab-fade--left" />}
      {showRightFade && <div className="tab-fade tab-fade--right" />}
      <div ref={scrollRef} style={{ overflowX: 'auto', scrollbarWidth: 'none', msOverflowStyle: 'none', WebkitOverflowScrolling: 'touch' }}>
        {children}
      </div>
      <TabStyles />
    </div>
  );
}

function Badge({ count, active }: { count: number | undefined; active: boolean }) {
  if (count === undefined || count <= 0) return null;
  return (
    <span
      style={{
        minWidth: 16,
        height: 16,
        padding: '0 4px',
        borderRadius: 8,
        marginLeft: '0.4rem',
        background: active ? 'var(--green-muted)' : 'var(--surface-2)',
        color: active ? 'var(--green)' : 'var(--fg-dim)',
        fontSize: '0.6rem',
        fontWeight: 700,
        fontFamily: 'var(--font-mono)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: `1px solid ${active ? 'var(--green-border)' : 'var(--border)'}`,
      }}
    >
      {count}
    </span>
  );
}

const listStyle: CSSProperties = { display: 'flex', gap: 0, width: 'max-content', minWidth: '100%' };

function tabStyle(active: boolean): CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.4rem',
    padding: '0.65rem 0.85rem',
    fontSize: '0.75rem',
    fontWeight: active ? 600 : 500,
    fontFamily: 'var(--font-body)',
    color: active ? 'var(--fg)' : 'var(--fg-muted)',
    textDecoration: 'none',
    borderBottom: active ? '2px solid var(--green)' : '2px solid transparent',
    whiteSpace: 'nowrap',
    transition: 'color 120ms, border-color 120ms',
    flexShrink: 0,
  };
}

function TabStyles() {
  return (
    <style>{`
      .tab-fade { position: absolute; top: 0; bottom: 0; width: 32px; pointer-events: none; z-index: 1; }
      .tab-fade--left { left: 0; background: linear-gradient(to right, var(--bg), transparent); }
      .tab-fade--right { right: 0; background: linear-gradient(to left, var(--bg), transparent); }
    `}</style>
  );
}
