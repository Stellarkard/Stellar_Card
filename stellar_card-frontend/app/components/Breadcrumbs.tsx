// Breadcrumb navigation. Auto-derives path segments from the current
// pathname and renders them as a trail. Accepts optional overrides for
// segment labels, or a pre-derived trail (used by wrappers that also
// emit structured data from the same trail). Compact by default; fits
// in the dashboard header.
//
// Mobile truncation: the nav clips (overflow: hidden, nowrap) so a long
// trail never produces a horizontal scrollbar. Every crumb except the
// last is allowed to shrink (flex: 0 1 auto, min-width: 0, ellipsis),
// while the final crumb is pinned (flex: 0 0 auto) so the page you are
// on always stays visible — middle crumbs squeeze, then disappear first.

'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  buildBreadcrumbTrail,
  type BreadcrumbTrailItem,
  type SegmentOverride,
} from './navigationConfig';

interface Props {
  overrides?: Record<string, SegmentOverride>;
  className?: string;
  /**
   * Pre-derived trail. When provided it is rendered verbatim instead of
   * re-deriving from the pathname, so callers can hand the exact same
   * array to a JSON-LD builder without risk of drift.
   */
  items?: BreadcrumbTrailItem[];
}

export function Breadcrumbs({ overrides = {}, className, items }: Props) {
  const pathname = usePathname() || '';
  const trail = items ?? buildBreadcrumbTrail(pathname, overrides);

  if (trail.length === 0) return null;

  return (
    <nav
      aria-label="Breadcrumb"
      className={className}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '0.3rem',
        fontSize: '0.7rem',
        fontFamily: 'var(--font-mono)',
        color: 'var(--fg-dim)',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        minWidth: 0,
      }}
    >
      {trail.map((item, i) => {
        // Defensive: trust isLast when present, otherwise fall back to
        // position so a hand-built trail still pins the final crumb.
        const isFinal = item.isLast || i === trail.length - 1;
        return (
          <span
            key={item.href + i}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.3rem',
              // Final crumb never shrinks; everything before it may.
              flex: isFinal ? '0 0 auto' : '0 1 auto',
              minWidth: 0,
              overflow: isFinal ? 'visible' : 'hidden',
            }}
          >
            {i > 0 && (
              <span style={{ color: 'var(--fg-dim)', opacity: 0.4, fontSize: '0.6rem' }}>/</span>
            )}
            {isFinal ? (
              <span style={{ color: 'var(--fg-muted)', fontWeight: 500 }}>{item.label}</span>
            ) : (
              <Link
                href={item.href}
                style={{
                  color: 'var(--fg-dim)',
                  textDecoration: 'none',
                  transition: 'color 0.2s var(--ease-out)',
                  display: 'block',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {item.label}
              </Link>
            )}
          </span>
        );
      })}
    </nav>
  );
}
