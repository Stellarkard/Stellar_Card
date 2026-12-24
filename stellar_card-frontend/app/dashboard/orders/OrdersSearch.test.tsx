import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Highlight } from './Highlight';
import { OrdersSearchInput } from './OrdersSearchInput';

describe('Highlight', () => {
  it('renders plain text when there is no query', () => {
    expect(renderToStaticMarkup(<Highlight text="Shopping Agent" query="" />)).toBe(
      'Shopping Agent',
    );
  });

  it('renders plain text when nothing matches', () => {
    expect(renderToStaticMarkup(<Highlight text="Shopping Agent" query="zzz" />)).toBe(
      'Shopping Agent',
    );
  });

  it('wraps each match in <mark>, keeping the original casing', () => {
    const html = renderToStaticMarkup(<Highlight text="Shopping Agent" query="ping" />);
    expect(html).toContain('<mark');
    expect(html.match(/<mark/g)).toHaveLength(1);
    expect(html).toMatch(/<mark[^>]*>ping<\/mark>/);
    expect(html.replace(/<[^>]+>/g, '')).toBe('Shopping Agent');
  });

  it('marks every occurrence', () => {
    const html = renderToStaticMarkup(<Highlight text="abcabc" query="bc" />);
    expect(html.match(/<mark/g)).toHaveLength(2);
  });

  it('never turns order data into markup', () => {
    const html = renderToStaticMarkup(
      <Highlight text={'<img src=x onerror=alert(1)>'} query="img" />,
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;');
    expect(html.replace(/<[^>]+>/g, '')).toBe('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('highlights regex characters literally', () => {
    const html = renderToStaticMarkup(<Highlight text="a.b" query="." />);
    expect(html).toMatch(/<mark[^>]*>\.<\/mark>/);
  });
});

describe('OrdersSearchInput', () => {
  const render = (value: string) =>
    renderToStaticMarkup(<OrdersSearchInput value={value} onChange={vi.fn()} onClear={vi.fn()} />);

  it('is a labelled search landmark with a search icon', () => {
    const html = render('');
    expect(html).toContain('role="search"');
    expect(html).toContain('aria-label="Search orders"');
    expect(html).toContain('<svg');
    expect(html).toContain('type="text"');
  });

  it('mentions every searchable field in its placeholder', () => {
    const html = render('');
    for (const word of ['order ID', 'agent', 'address', 'tx hash', 'merchant']) {
      expect(html).toContain(word);
    }
  });

  it('shows no clear button while the box is empty', () => {
    expect(render('')).not.toContain('Clear search');
  });

  it('shows a clear button once there is text', () => {
    const html = render('visa');
    expect(html).toContain('aria-label="Clear search"');
    expect(html).toContain('value="visa"');
  });

  it('turns off browser autofill and spell checking for ids and addresses', () => {
    const html = render('');
    // React may emit these in camelCase or lower case; both are the same attribute.
    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toMatch(/spellcheck="false"/i);
  });
});
