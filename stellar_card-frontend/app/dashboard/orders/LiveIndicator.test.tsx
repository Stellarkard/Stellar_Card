import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LiveIndicator } from './LiveIndicator';
import { OrderStatusPill } from '../_ui/OrderStatusPill';

describe('LiveIndicator', () => {
  const render = (state: 'connecting' | 'live' | 'polling' | 'closed') =>
    renderToStaticMarkup(<LiveIndicator state={state} />);

  it.each([
    ['connecting', 'Connecting…'],
    ['live', 'Live'],
    ['polling', 'Polling every 5s'],
    ['closed', 'Paused'],
  ] as const)('labels the %s state', (state, label) => {
    const html = render(state);
    expect(html).toContain(label);
    expect(html).toContain(`data-state="${state}"`);
  });

  it('is a polite live region so a switch to polling is announced', () => {
    const html = render('polling');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it('explains the polling fallback in a tooltip', () => {
    expect(render('polling')).toContain('refresh every 5 seconds');
  });
});

describe('OrderStatusPill flash', () => {
  it('has no animation wrapper by default', () => {
    const html = renderToStaticMarkup(<OrderStatusPill status="delivered" />);
    expect(html).not.toContain('order-status-flash');
    expect(html).not.toContain('data-flash');
  });

  it('wraps the badge in the pulse class when given a flash key', () => {
    const html = renderToStaticMarkup(<OrderStatusPill status="delivered" flashKey={1} />);
    expect(html).toContain('class="order-status-flash"');
    expect(html).toContain('data-flash="true"');
  });

  it('shows the same badge either way', () => {
    const plain = renderToStaticMarkup(<OrderStatusPill status="delivered" />);
    const flashed = renderToStaticMarkup(<OrderStatusPill status="delivered" flashKey={3} />);
    expect(flashed).toContain(plain);
  });

  it('still renders a flash for key 0', () => {
    expect(renderToStaticMarkup(<OrderStatusPill status="failed" flashKey={0} />)).toContain(
      'order-status-flash',
    );
  });
});
