// Tests for the theme toggle (issue #852): the cycle order and the
// accessible label.

import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeToggle, nextTheme } from './ThemeToggle';

describe('nextTheme', () => {
  it('cycles dark, light, system, then back to dark', () => {
    expect(nextTheme('dark')).toBe('light');
    expect(nextTheme('light')).toBe('system');
    expect(nextTheme('system')).toBe('dark');
  });

  it('returns to dark after three steps from any start', () => {
    for (const start of ['dark', 'light', 'system'] as const) {
      expect(nextTheme(nextTheme(nextTheme(start)))).toBe(start);
    }
  });
});

describe('ThemeToggle markup', () => {
  it('is a real button labelled with the current theme', () => {
    const html = renderToStaticMarkup(<ThemeToggle />);
    expect(html).toMatch(/^<button/);
    expect(html).toContain('aria-label="Switch theme (current: dark)"');
  });

  it('passes through a className', () => {
    const html = renderToStaticMarkup(<ThemeToggle className="dashboard-header-theme" />);
    expect(html).toContain('class="dashboard-header-theme"');
  });
});
