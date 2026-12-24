import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExportMenu } from './ExportMenu';

const render = (count: number) =>
  renderToStaticMarkup(<ExportMenu count={count} onExport={vi.fn()} />);

describe('ExportMenu', () => {
  it('renders an Export button that opens a menu', () => {
    const html = render(3);
    expect(html).toContain('Export');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('keeps the menu closed until it is opened', () => {
    const html = render(3);
    expect(html).not.toContain('role="menu"');
    expect(html).not.toContain('Export as CSV');
  });

  it('says how many orders will be exported', () => {
    expect(render(3)).toContain('title="Export 3 orders"');
    expect(render(1)).toContain('title="Export 1 order"');
  });

  it('is disabled, with a reason, when there is nothing to export', () => {
    const html = render(0);
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(html).toContain('No orders to export');
  });

  it('is enabled when there are orders', () => {
    expect(render(5)).not.toMatch(/<button[^>]*disabled/);
  });
});
