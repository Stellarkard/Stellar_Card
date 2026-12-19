// Comprehensive tests for the shared responsive navigation configuration
// and pure helpers (Part 2). Runs in the Node test project (no DOM).

import { describe, it, expect } from 'vitest';
import {
  NAV_BREAKPOINTS,
  isActivePath,
  BREADCRUMB_LABELS,
  buildBreadcrumbTrail,
  buildBreadcrumbListJsonLd,
  PRIMARY_NAV_ITEMS,
  MORE_NAV_ITEMS,
} from './navigationConfig';

describe('NAV_BREAKPOINTS', () => {
  it('exposes consistent, ascending breakpoints', () => {
    expect(NAV_BREAKPOINTS.mobile).toBe(640);
    expect(NAV_BREAKPOINTS.tablet).toBe(860);
    expect(NAV_BREAKPOINTS.sidebar).toBe(768);
  });
});

describe('isActivePath', () => {
  it('matches an exact path', () => {
    expect(isActivePath('/pricing', '/pricing')).toBe(true);
  });

  it('matches nested paths', () => {
    expect(isActivePath('/docs/quickstart', '/docs')).toBe(true);
    expect(isActivePath('/docs/quickstart/install', '/docs')).toBe(true);
  });

  it('does not match sibling or prefix lookalikes', () => {
    expect(isActivePath('/pricing', '/docs')).toBe(false);
    // "/docs" must not match "/documentation" via the trailing-slash guard.
    expect(isActivePath('/documentation', '/docs')).toBe(false);
  });

  it('handles the root path as a literal match only', () => {
    expect(isActivePath('/', '/')).toBe(true);
    // Root should not be treated as matching everything under it.
    expect(isActivePath('/pricing', '/')).toBe(false);
  });

  it('handles query strings as part of the exact pathname', () => {
    // Pathname from usePathname() excludes the query string, so no special
    // handling is expected; this just documents current behavior.
    expect(isActivePath('/orders?status=pending', '/orders?status=pending')).toBe(true);
  });
});

describe('BREADCRUMB_LABELS', () => {
  it('maps known dashboard segments to human labels', () => {
    expect(BREADCRUMB_LABELS.dashboard).toBe('Dashboard');
    expect(BREADCRUMB_LABELS.agents).toBe('Agents');
    expect(BREADCRUMB_LABELS.audit).toBe('Audit log');
  });
});

describe('buildBreadcrumbTrail', () => {
  it('returns an empty trail for a bare path', () => {
    expect(buildBreadcrumbTrail('/')).toEqual([]);
    expect(buildBreadcrumbTrail('')).toEqual([]);
  });

  it('returns an empty trail for a single segment', () => {
    expect(buildBreadcrumbTrail('/dashboard')).toEqual([]);
  });

  it('builds a trail with cumulative hrefs and labels', () => {
    const trail = buildBreadcrumbTrail('/dashboard/agents/agent-123');
    expect(trail.map((t) => t.label)).toEqual(['Dashboard', 'Agents', 'agent-123']);
    expect(trail.map((t) => t.href)).toEqual([
      '/dashboard',
      '/dashboard/agents',
      '/dashboard/agents/agent-123',
    ]);
  });

  it('marks only the final segment as last', () => {
    const trail = buildBreadcrumbTrail('/dashboard/agents/agent-123');
    expect(trail.map((t) => t.isLast)).toEqual([false, false, true]);
  });

  it('applies label overrides without changing the href', () => {
    const trail = buildBreadcrumbTrail('/dashboard/agents/agent-123', {
      'agent-123': { label: 'Acme Corp' },
    });
    expect(trail[2]!.label).toBe('Acme Corp');
    expect(trail[2]!.href).toBe('/dashboard/agents/agent-123');
  });

  it('applies href overrides for non-final segments', () => {
    const trail = buildBreadcrumbTrail('/dashboard/agents', {
      agents: { label: 'All Agents', href: '/dashboard/agents?tab=all' },
    });
    expect(trail[0]!.label).toBe('Dashboard');
    expect(trail[1]!.label).toBe('All Agents');
    expect(trail[1]!.href).toBe('/dashboard/agents?tab=all');
  });

  it('falls back to the raw segment when no label or map entry exists', () => {
    const trail = buildBreadcrumbTrail('/dashboard/unknown-segment');
    expect(trail[1]!.label).toBe('unknown-segment');
  });

  it('ignores leading/trailing slashes and duplicate separators', () => {
    const trail = buildBreadcrumbTrail('/dashboard/agents/');
    expect(trail.map((t) => t.label)).toEqual(['Dashboard', 'Agents']);
  });

  it('handles an empty overrides object', () => {
    const trail = buildBreadcrumbTrail('/dashboard/settings', {});
    expect(trail).toHaveLength(2);
  });
});

describe('platform administration trails', () => {
  it('maps the platform index to Dashboard / Platform', () => {
    const trail = buildBreadcrumbTrail('/dashboard/platform');
    expect(trail.map((t) => t.label)).toEqual(['Dashboard', 'Platform']);
    expect(trail.map((t) => t.isLast)).toEqual([false, true]);
  });

  it('maps every platform sub-route to a human-readable crumb', () => {
    const cases: [string, string][] = [
      ['/dashboard/platform/treasury', 'Treasury'],
      ['/dashboard/platform/unmatched', 'Unmatched'],
      ['/dashboard/platform/agents', 'Agents'],
      ['/dashboard/platform/approvals', 'Approvals'],
      ['/dashboard/platform/audit', 'Audit log'],
      ['/dashboard/platform/health', 'Health'],
      ['/dashboard/platform/margins', 'Margins'],
      ['/dashboard/platform/orders', 'Orders'],
      ['/dashboard/platform/users', 'All users'],
      ['/dashboard/platform/webhooks', 'Webhooks'],
    ];

    for (const [pathname, lastLabel] of cases) {
      const trail = buildBreadcrumbTrail(pathname);
      expect(
        trail.map((t) => t.label),
        pathname,
      ).toEqual(['Dashboard', 'Platform', lastLabel]);
    }
  });

  it('builds cumulative hrefs for nested platform routes', () => {
    const trail = buildBreadcrumbTrail('/dashboard/platform/treasury');
    expect(trail.map((t) => t.href)).toEqual([
      '/dashboard',
      '/dashboard/platform',
      '/dashboard/platform/treasury',
    ]);
  });

  it('falls back to the raw segment only for unknown platform children', () => {
    const trail = buildBreadcrumbTrail('/dashboard/platform/does-not-exist');
    expect(trail[2]!.label).toBe('does-not-exist');
  });
});

describe('buildBreadcrumbListJsonLd', () => {
  it('returns null for an empty trail', () => {
    expect(buildBreadcrumbListJsonLd([])).toBeNull();
  });

  it('emits a BreadcrumbList with 1-based positions', () => {
    const jsonLd = buildBreadcrumbListJsonLd(buildBreadcrumbTrail('/dashboard/platform/treasury'));
    expect(jsonLd).not.toBeNull();
    expect(jsonLd!['@context']).toBe('https://schema.org');
    expect(jsonLd!['@type']).toBe('BreadcrumbList');
    expect(jsonLd!.itemListElement.map((i) => i.position)).toEqual([1, 2, 3]);
    expect(jsonLd!.itemListElement.every((i) => i['@type'] === 'ListItem')).toBe(true);
  });

  it('resolves absolute item URLs against the site origin', () => {
    const jsonLd = buildBreadcrumbListJsonLd(buildBreadcrumbTrail('/dashboard/platform/treasury'));
    expect(jsonLd!.itemListElement.map((i) => i.item)).toEqual([
      'https://stellar_card.com/dashboard',
      'https://stellar_card.com/dashboard/platform',
      'https://stellar_card.com/dashboard/platform/treasury',
    ]);
  });

  it('tolerates an origin with a trailing slash', () => {
    const jsonLd = buildBreadcrumbListJsonLd(
      buildBreadcrumbTrail('/dashboard/platform'),
      'https://example.test/',
    );
    expect(jsonLd!.itemListElement[0]!.item).toBe('https://example.test/dashboard');
  });

  it('uses exactly the same names and hrefs as the rendered trail', () => {
    const trail = buildBreadcrumbTrail('/dashboard/platform/unmatched');
    const jsonLd = buildBreadcrumbListJsonLd(trail);
    expect(jsonLd!.itemListElement.map((i) => i.name)).toEqual(trail.map((t) => t.label));
    expect(
      jsonLd!.itemListElement.map((i) => i.item.replace('https://stellar_card.com', '')),
    ).toEqual(trail.map((t) => t.href));
  });

  it('round-trips through JSON.stringify without loss', () => {
    const trail = buildBreadcrumbTrail('/dashboard/platform/margins');
    const jsonLd = buildBreadcrumbListJsonLd(trail);
    expect(JSON.parse(JSON.stringify(jsonLd))).toEqual(jsonLd);
  });
});

describe('marketing nav item configuration', () => {
  it('exposes the primary links with labels and hrefs', () => {
    expect(PRIMARY_NAV_ITEMS.map((i) => i.href)).toEqual([
      '/pricing',
      '/docs',
      '/changelog',
      '/company',
    ]);
    expect(PRIMARY_NAV_ITEMS.map((i) => i.label)).toEqual([
      'Pricing',
      'Docs',
      'Changelog',
      'Company',
    ]);
  });

  it('exposes the more-menu items with body descriptions', () => {
    expect(MORE_NAV_ITEMS.length).toBe(5);
    expect(MORE_NAV_ITEMS.every((i) => !!i.body)).toBe(true);
    expect(MORE_NAV_ITEMS[0]).toEqual({
      href: '/compare',
      label: 'Compare',
      body: 'vs corporate + shared cards',
    });
  });

  it('keeps primary and more hrefs disjoint', () => {
    const moreHrefs = new Set(MORE_NAV_ITEMS.map((i) => i.href));
    expect(PRIMARY_NAV_ITEMS.some((i) => moreHrefs.has(i.href))).toBe(false);
  });
});
