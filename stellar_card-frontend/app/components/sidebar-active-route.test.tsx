// Tests for the dashboard sidebar active-route indicator (issue #845).
// Renders the real Sidebar to static markup and mocks only the hooks it reads.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const nav = vi.hoisted(() => ({
  pathname: '/dashboard/overview',
  can: () => true,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: () => {} }),
}));

vi.mock('../dashboard/_lib/DashboardProvider', () => ({
  useDashboard: () => ({ approvals: [], user: { is_platform_owner: false } }),
}));

vi.mock('../dashboard/_lib/usePermissions', () => ({
  usePermissions: () => ({ can: nav.can }),
}));

vi.mock('@/app/components/Wordmark', () => ({ Wordmark: () => null }));

import { Sidebar } from '../dashboard/_shell/Sidebar';

/** Each rendered nav link, as the opening <a ...> tag, keyed by its href. */
function linkTags(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>/g)) {
    out[m[1]] = m[0];
  }
  return out;
}

describe('Sidebar active route indicator', () => {
  beforeEach(() => {
    nav.pathname = '/dashboard/overview';
    nav.can = () => true;
  });

  it('marks the current page with aria-current="page"', () => {
    nav.pathname = '/dashboard/alerts';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/alerts']).toContain('aria-current="page"');
  });

  it('marks only one link as current', () => {
    nav.pathname = '/dashboard/alerts';
    const html = renderToStaticMarkup(<Sidebar />);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('does not set aria-current on inactive links', () => {
    nav.pathname = '/dashboard/alerts';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/audit']).not.toContain('aria-current');
    expect(tags['/dashboard/overview']).not.toContain('aria-current');
  });

  it('treats a nested route as its parent section', () => {
    nav.pathname = '/dashboard/agents/abc-123';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/agents']).toContain('aria-current="page"');
  });

  it('does not match a sibling whose name only shares a prefix', () => {
    // /dashboard/orders must not match /dashboard/ordersX.
    nav.pathname = '/dashboard/ordersX';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/orders']).not.toContain('aria-current');
  });

  it('gives the active link a visible left bar, not only a colour change', () => {
    nav.pathname = '/dashboard/alerts';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/alerts']).toContain('border-left:3px solid var(--fg)');
    expect(tags['/dashboard/audit']).toContain('border-left:3px solid transparent');
  });

  it('keeps the bar width constant so the layout does not shift when the route changes', () => {
    nav.pathname = '/dashboard/alerts';
    const active = linkTags(renderToStaticMarkup(<Sidebar />))['/dashboard/alerts'];
    expect(active).toContain('border-left:3px');
    nav.pathname = '/dashboard/overview';
    const inactive = linkTags(renderToStaticMarkup(<Sidebar />))['/dashboard/alerts'];
    expect(inactive).toContain('border-left:3px');
  });

  it('hides links the user has no permission for', () => {
    nav.pathname = '/dashboard/overview';
    nav.can = (p) => p !== 'alert:read';
    const tags = linkTags(renderToStaticMarkup(<Sidebar />));
    expect(tags['/dashboard/alerts']).toBeUndefined();
    expect(tags['/dashboard/audit']).toBeDefined();
  });
});
