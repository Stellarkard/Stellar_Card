// Breadcrumb trail rendering for the platform administration section:
// visible crumbs, Schema.org JSON-LD generated from the same trail, and
// the mobile truncation styles. Runs in the Node test project (no DOM)
// via renderToStaticMarkup, mirroring navigation-components.test.tsx.

import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlatformBreadcrumbs } from './PlatformBreadcrumbs';
import { Breadcrumbs } from './Breadcrumbs';
import { buildBreadcrumbTrail, type BreadcrumbListJsonLd } from './navigationConfig';

// Mutable pathname so each case controls what usePathname() returns.
const mockPathname = vi.hoisted(() => ({ current: '/dashboard/platform/treasury' }));

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname.current,
}));

function renderAt(pathname: string): string {
  mockPathname.current = pathname;
  return renderToStaticMarkup(<PlatformBreadcrumbs />);
}

function readJsonLd(markup: string): BreadcrumbListJsonLd | null {
  const match = markup.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;
  return JSON.parse(match[1]!) as BreadcrumbListJsonLd;
}

describe('PlatformBreadcrumbs', () => {
  it('renders a labelled breadcrumb nav for a nested platform route', () => {
    const markup = renderAt('/dashboard/platform/treasury');
    expect(markup).toContain('aria-label="Breadcrumb"');
    expect(markup).toContain('Dashboard');
    expect(markup).toContain('Platform');
    expect(markup).toContain('Treasury');
    // The current page is plain text, not a link.
    expect(markup).not.toContain('href="/dashboard/platform/treasury"');
    // Ancestors are links.
    expect(markup).toContain('href="/dashboard/platform"');
  });

  it('renders breadcrumbs for the platform index page too', () => {
    const markup = renderAt('/dashboard/platform');
    expect(markup).toContain('aria-label="Breadcrumb"');
    expect(markup).toContain('>Dashboard<');
    expect(markup).toContain('>Platform<');
  });

  it('emits JSON-LD alongside the nav', () => {
    const markup = renderAt('/dashboard/platform/unmatched');
    const jsonLd = readJsonLd(markup);
    expect(jsonLd).not.toBeNull();
    expect(jsonLd!['@context']).toBe('https://schema.org');
    expect(jsonLd!['@type']).toBe('BreadcrumbList');
  });

  it('generates JSON-LD from the same trail it renders (no drift)', () => {
    const pathname = '/dashboard/platform/treasury';
    const markup = renderAt(pathname);
    const trail = buildBreadcrumbTrail(pathname);
    const jsonLd = readJsonLd(markup)!;

    const items = jsonLd.itemListElement;
    expect(items.map((i) => i.name)).toEqual(trail.map((t) => t.label));
    expect(items.map((i) => i.position)).toEqual(trail.map((_, i) => i + 1));
    expect(items.map((i) => i.item)).toEqual(trail.map((t) => `https://stellar_card.com${t.href}`));
    // The rendered markup carries the same names as the JSON-LD.
    for (const item of items) {
      expect(markup).toContain(`>${item.name}<`);
    }
  });

  it('renders nothing when the path has no trail', () => {
    expect(renderAt('/dashboard')).toBe('');
  });
});

describe('Breadcrumbs mobile truncation', () => {
  const longTrail = buildBreadcrumbTrail(
    '/dashboard/platform/margins/fee-configs/usd-standard-regional',
  );

  it('clips instead of scrolling horizontally', () => {
    const markup = renderToStaticMarkup(<Breadcrumbs items={longTrail} />);
    expect(markup).toContain('overflow:hidden');
    expect(markup).toContain('white-space:nowrap');
  });

  it('pins the final crumb and lets middle crumbs squeeze', () => {
    const markup = renderToStaticMarkup(<Breadcrumbs items={longTrail} />);
    // Exactly one crumb is pinned at its natural width: the last one.
    expect(markup.match(/flex:0 0 auto/g)).toHaveLength(1);
    // Every other crumb is shrinkable with an ellipsis.
    expect(markup.match(/flex:0 1 auto/g)).toHaveLength(longTrail.length - 1);
    expect(markup).toContain('text-overflow:ellipsis');
    expect(markup).toContain('min-width:0');
  });

  it('still renders every crumb label for assistive tech', () => {
    const markup = renderToStaticMarkup(<Breadcrumbs items={longTrail} />);
    for (const item of longTrail) {
      expect(markup).toContain(item.label);
    }
  });
});
