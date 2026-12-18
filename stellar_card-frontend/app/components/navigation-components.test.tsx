// Tests for the navigation components (issues #845-#853). Runs in the node
// project: components render to static markup and the navigation hooks are
// mocked. Interaction tests that need a DOM are not here; this repo's node
// project has no DOM environment and no @testing-library/react.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const nav = vi.hoisted(() => ({ pathname: '/dashboard/overview', search: '' }));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));

import { ResponsiveNav } from './ResponsiveNav';
import { MobileDrawer } from './MobileDrawer';
import { TabNav } from './TabNav';

const items = [
  { href: '/features', label: 'Features', description: 'Explore capabilities' },
  { href: '/pricing', label: 'Pricing', description: 'Transparent plans' },
  { href: '/docs', label: 'Docs', description: 'API reference' },
];

beforeEach(() => {
  nav.pathname = '/dashboard/overview';
  nav.search = '';
});

describe('ResponsiveNav markup', () => {
  it('renders the horizontal variant by default, with a labelled menu toggle', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={items} />);
    expect(html).toContain('responsive-nav-horizontal');
    expect(html).toContain('aria-label="Menu"');
    expect(html).toContain('class="responsive-nav-toggle"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('ties the toggle to the panel it controls', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={items} />);
    const controls = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(controls).toBeTruthy();
    expect(html).toContain(`id="${controls}"`);
  });

  it('keeps the mobile panel closed until the toggle opens it', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={items} />);
    // The style block names [data-open] as a selector, so check the rendered attribute.
    expect(html).not.toContain('responsive-nav-panel" data-open');
  });

  it('marks the current route with aria-current="page"', () => {
    nav.pathname = '/pricing';
    const html = renderToStaticMarkup(<ResponsiveNav items={items} />);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*>|href="\/pricing"[^>]*aria-current="page"/);
  });

  it('renders the vertical variant without a mobile toggle', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={items} variant="vertical" />);
    expect(html).toContain('responsive-nav-vertical');
    expect(html).not.toContain('class="responsive-nav-toggle"');
  });

  it('renders the sidebar variant without a mobile toggle', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={items} variant="sidebar" />);
    expect(html).toContain('responsive-nav-sidebar');
    expect(html).toContain('aria-label="Sidebar navigation"');
    expect(html).not.toContain('class="responsive-nav-toggle"');
  });

  it('handles an empty item list', () => {
    const html = renderToStaticMarkup(<ResponsiveNav items={[]} />);
    expect(html).toContain('responsive-nav-content');
  });
});

describe('ResponsiveNav viewport rules (issue #851)', () => {
  const css = (html: string) => html.slice(html.indexOf('<style>'));

  it('fixes the mobile bar to the top of the viewport with a backdrop blur', () => {
    const style = css(renderToStaticMarkup(<ResponsiveNav items={items} />));
    expect(style).toMatch(/@media \(max-width: 767px\)/);
    expect(style).toMatch(/position: fixed; top: 0; left: 0; right: 0;/);
    expect(style).toMatch(/backdrop-filter: blur\(10px\)/);
  });

  it('reserves space under the fixed bar so content is not hidden', () => {
    const style = css(renderToStaticMarkup(<ResponsiveNav items={items} />));
    // The bar and the spacer must agree on height, or the bottom of the bar
    // covers the top of the page.
    expect(style).toMatch(/height: 56px;\s*padding: 0 1rem;/);
    expect(style).toMatch(/\.responsive-nav-spacer \{ display: block; height: 56px; \}/);
  });

  it('switches between mobile and desktop at the same 768px breakpoint', () => {
    const style = css(renderToStaticMarkup(<ResponsiveNav items={items} />));
    expect(style).toContain('max-width: 767px');
    expect(style).toContain('min-width: 768px');
  });

  it('truncates long labels so a 375px screen does not scroll sideways', () => {
    const style = css(renderToStaticMarkup(<ResponsiveNav items={items} />));
    expect(style).toMatch(/\.responsive-nav-horizontal \.responsive-nav-label \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/);
    expect(style).toMatch(/\.responsive-nav-horizontal \{ max-width: 100%; overflow-x: hidden; \}/);
  });

  it('animates the hamburger into a close icon and turns that off for reduced motion', () => {
    const style = css(renderToStaticMarkup(<ResponsiveNav items={items} />));
    expect(style).toContain('aria-expanded="true"] .responsive-nav-toggle-line:nth-child(1)');
    expect(style).toContain('@media (prefers-reduced-motion: reduce)');
  });
});

describe('MobileDrawer markup (issue #848)', () => {
  it('renders the dialog and its overlay when open', () => {
    const html = renderToStaticMarkup(
      <MobileDrawer open={true} onClose={() => {}}>
        <div>Sidebar content</div>
      </MobileDrawer>,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Navigation drawer"');
    expect(html).toContain('mobile-drawer-overlay');
    expect(html).toContain('Sidebar content');
  });

  it('hides the panel and omits the overlay when closed', () => {
    const html = renderToStaticMarkup(
      <MobileDrawer open={false} onClose={() => {}}>
        <div>Sidebar content</div>
      </MobileDrawer>,
    );
    expect(html).toContain('visibility:hidden');
    expect(html).not.toContain('mobile-drawer-overlay');
    expect(html).not.toContain('aria-modal="true"');
  });

  it('uses the ariaLabel prop', () => {
    const html = renderToStaticMarkup(
      <MobileDrawer open={true} onClose={() => {}} ariaLabel="Admin menu">
        <div />
      </MobileDrawer>,
    );
    expect(html).toContain('aria-label="Admin menu"');
  });
});

describe('TabNav markup (route mode)', () => {
  const tabs = [
    { href: '/dashboard/overview', label: 'Overview' },
    { href: '/dashboard/agents', label: 'Agents', badge: 3 },
    { href: '/dashboard/orders', label: 'Orders' },
  ];

  it('renders every tab label and badge', () => {
    const html = renderToStaticMarkup(<TabNav tabs={tabs} />);
    expect(html).toContain('Overview');
    expect(html).toContain('Agents');
    expect(html).toContain('Orders');
    expect(html).toContain('>3<');
  });

  it('renders an empty tab list without crashing', () => {
    expect(() => renderToStaticMarkup(<TabNav tabs={[]} />)).not.toThrow();
  });
});
