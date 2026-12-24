// Unit tests for the ⌘K command palette.
//
// Two layers:
//
//   1. The pure helpers (fuzzyScore / scoreCommand / rankCommands /
//      moveCursor) — no DOM, run in the default node environment.
//   2. The component itself — this file opts into jsdom via the
//      `@vitest-environment` pragma and renders with react-dom/client
//      directly. @testing-library/react is installed but its peer
//      @testing-library/dom is not (pre-existing on main — every
//      testing-library suite in the repo fails on import), so these
//      tests hand-roll the small amount of DOM plumbing they need
//      instead of adding a dependency this issue didn't ask for.
//
// The component's context dependencies (router, dashboard state,
// permissions, theme, API) are mocked at the module boundary so the
// palette can be exercised as a pure interaction surface.

// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  CommandPalette,
  fuzzyScore,
  scoreCommand,
  rankCommands,
  moveCursor,
} from '../dashboard/_shell/CommandPalette';

const pushMock = vi.hoisted(() => vi.fn());
const canMock = vi.hoisted(() => vi.fn((permission: string) => permission !== 'agent:never'));
const fetchMerchantsMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), back: vi.fn() }),
}));

vi.mock('../dashboard/_lib/DashboardProvider', () => ({
  useDashboard: () => ({
    loading: false,
    authError: null,
    user: { role: 'admin' },
    info: null,
    agents: [{ id: 'agent-1', label: 'Alpha agent' }],
    orders: [{ id: 'order-12345678', amount_usdc: 12, status: 'paid' }],
    approvals: [],
    walletBalances: {},
    refresh: async () => {},
  }),
}));

vi.mock('../dashboard/_lib/usePermissions', () => ({
  usePermissions: () => ({ role: 'admin', can: canMock, all: {} }),
}));

vi.mock('../dashboard/_lib/api', () => ({
  logout: vi.fn(),
  fetchMerchants: fetchMerchantsMock,
}));

vi.mock('../dashboard/_ui/theme', () => ({
  applyTheme: vi.fn(),
  loadTheme: () => 'dark',
  saveTheme: vi.fn(),
}));

// React needs to know it is inside an act() environment when driving
// react-dom/client by hand.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MERCHANT = {
  id: 'm-1',
  name: 'Amazon',
  logo_url: '',
  card_image_url: '',
  country: 'US',
  currency: 'USD',
  min_amount: 10,
  max_amount: 500,
  redeem_location: 'online',
  redeem_type: 'code',
  enabled: true,
  description: 'Gift cards',
};

let container: HTMLDivElement;
let root: Root | undefined;

function renderPalette(props: { defaultOpen?: boolean } = {}) {
  act(() => {
    root = createRoot(container);
    root.render(<CommandPalette {...props} />);
  });
}

function pressKey(target: Window | Element, key: string, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

function typeQuery(value: string) {
  const input = screenInput();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  act(() => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function screenInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (!input) throw new Error('combobox input not rendered');
  return input;
}

function optionTitles(): string[] {
  return Array.from(document.querySelectorAll('[role="option"]')).map((el) => el.textContent ?? '');
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  pushMock.mockClear();
  canMock.mockClear();
  canMock.mockImplementation(() => true);
  fetchMerchantsMock.mockReset();
  fetchMerchantsMock.mockResolvedValue({ merchants: [MERCHANT] });
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
  document.body.innerHTML = '';
});

// ── pure helpers ─────────────────────────────────────────────────────────────

describe('fuzzyScore', () => {
  it('matches subsequences case-insensitively', () => {
    expect(fuzzyScore('ovw', 'Overview')).not.toBeNull();
    expect(fuzzyScore('OVW', 'overview')).not.toBeNull();
  });

  it('rejects queries that are not subsequences', () => {
    expect(fuzzyScore('xyz', 'Overview')).toBeNull();
    expect(fuzzyScore('wvo', 'Overview')).toBeNull(); // wrong order
  });

  it('scores word starts and consecutive runs above scattered hits', () => {
    const tight = fuzzyScore('set', 'Settings');
    const loose = fuzzyScore('set', 'Assets');
    expect(tight).not.toBeNull();
    expect(loose).not.toBeNull();
    expect(tight!).toBeGreaterThan(loose!);
  });

  it('returns 0 for an empty query', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
    expect(fuzzyScore('   ', 'anything')).toBe(0);
  });
});

describe('scoreCommand', () => {
  it('ranks a title hit above a hint-only hit', () => {
    const direct = scoreCommand('ord', { title: 'Orders', section: 'Go to' });
    const hintOnly = scoreCommand('ord', { title: 'Unrelated', hint: 'orders', section: 'Go to' });
    expect(direct!).toBeGreaterThan(hintOnly!);
  });

  it('returns 0 for an empty query regardless of fields', () => {
    expect(scoreCommand('', { title: 'Orders', hint: 'g r', section: 'Orders' })).toBe(0);
  });

  it('returns null when no field matches', () => {
    expect(scoreCommand('qqq', { title: 'Orders', hint: 'g r', section: 'Orders' })).toBeNull();
  });
});

describe('rankCommands', () => {
  const commands = [
    { title: 'Go to Overview', hint: 'g o', section: 'Go to' as const },
    { title: 'Go to Orders', hint: 'g r', section: 'Go to' as const },
    { title: 'Sign out', section: 'Actions' as const },
    { title: 'Amazon', hint: 'US · USD', section: 'Merchants' as const },
  ];

  it('returns every command unchanged for an empty query', () => {
    expect(rankCommands(commands, '')).toEqual(commands);
  });

  it('filters out non-matches', () => {
    const ranked = rankCommands(commands, 'amazon');
    expect(ranked.map((c) => c.title)).toEqual(['Amazon']);
  });

  it('orders matches by score while keeping sections contiguous', () => {
    const ranked = rankCommands(commands, 'o');
    const titles = ranked.map((c) => c.title);
    // Every command containing an "o" survives…
    expect(titles).toHaveLength(4);
    // …and the section runs stay contiguous (Go to…, then Actions, then
    // Merchants) so the grouped list matches the cursor's index space.
    const sections = ranked.map((c) => c.section);
    const seen = new Set<string>();
    let previous = '';
    for (const section of sections) {
      if (section !== previous) {
        expect(seen.has(section)).toBe(false);
        seen.add(section);
        previous = section;
      }
    }
    // Overview (word-start "O") outranks Orders for the same query.
    expect(titles.indexOf('Go to Overview')).toBeLessThan(titles.indexOf('Go to Orders'));
  });

  it('returns a copy, not the original array', () => {
    const ranked = rankCommands(commands, '');
    expect(ranked).not.toBe(commands);
  });
});

describe('moveCursor', () => {
  it('moves down and clamps at the last item', () => {
    expect(moveCursor('ArrowDown', 0, 3)).toBe(1);
    expect(moveCursor('ArrowDown', 2, 3)).toBe(2);
  });

  it('moves up and clamps at the first item', () => {
    expect(moveCursor('ArrowUp', 2, 3)).toBe(1);
    expect(moveCursor('ArrowUp', 0, 3)).toBe(0);
  });

  it('returns null for keys it does not handle', () => {
    expect(moveCursor('Enter', 0, 3)).toBeNull();
    expect(moveCursor('a', 0, 3)).toBeNull();
  });

  it('is safe with an empty result list', () => {
    expect(moveCursor('ArrowDown', 0, 0)).toBe(0);
    expect(moveCursor('ArrowUp', 0, 0)).toBe(0);
  });
});

// ── component: open / close ──────────────────────────────────────────────────

describe('CommandPalette — open and close', () => {
  it('renders nothing while closed', () => {
    renderPalette();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens on Ctrl+K and closes on a second press', () => {
    renderPalette();
    pressKey(window, 'k', { ctrlKey: true });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    pressKey(window, 'k', { ctrlKey: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('opens on Cmd+K (metaKey)', () => {
    renderPalette();
    pressKey(window, 'k', { metaKey: true });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('closes on Escape', () => {
    renderPalette();
    pressKey(window, 'k', { ctrlKey: true });
    pressKey(window, 'Escape');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('starts open when defaultOpen is set (Storybook story)', () => {
    renderPalette({ defaultOpen: true });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('clears the query when it closes', () => {
    renderPalette({ defaultOpen: true });
    typeQuery('ovw');
    expect(screenInput().value).toBe('ovw');
    pressKey(window, 'Escape');
    pressKey(window, 'k', { ctrlKey: true });
    expect(screenInput().value).toBe('');
  });
});

// ── component: accessibility structure ───────────────────────────────────────

describe('CommandPalette — accessibility', () => {
  beforeEach(() => {
    renderPalette({ defaultOpen: true });
  });

  it('exposes a modal dialog', () => {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-modal')).toBe('true');
    expect(dialog!.getAttribute('aria-label')).toBe('Command palette');
  });

  it('wires the combobox to the listbox and the active option', () => {
    const input = screenInput();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe('command-palette-listbox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');

    const listbox = document.getElementById('command-palette-listbox');
    expect(listbox).not.toBeNull();
    expect(listbox!.getAttribute('role')).toBe('listbox');

    const activeId = input.getAttribute('aria-activedescendant');
    expect(activeId).toBeTruthy();
    const active = document.getElementById(activeId!);
    expect(active).not.toBeNull();
    expect(active!.getAttribute('aria-selected')).toBe('true');
    expect(active!.getAttribute('role')).toBe('option');
    expect(document.activeElement).toBe(input); // focus stays on the input
  });

  it('labels each section as a group', () => {
    const groups = Array.from(document.querySelectorAll('[role="group"]')).map((g) =>
      g.getAttribute('aria-label'),
    );
    expect(groups).toContain('Go to');
    expect(groups).toContain('Actions');
  });

  it('renders a blurred backdrop', () => {
    const overlay = document.querySelector('[role="presentation"]') as HTMLElement;
    expect(overlay.style.backdropFilter).toContain('blur');
  });
});

// ── component: interaction ───────────────────────────────────────────────────

describe('CommandPalette — interaction', () => {
  it('fuzzy-filters the list as you type', () => {
    renderPalette({ defaultOpen: true });
    typeQuery('ovw');
    const titles = optionTitles();
    expect(titles.some((t) => t.includes('Overview'))).toBe(true);
    expect(titles.some((t) => t.includes('Sign out'))).toBe(false);
  });

  it('shows the empty state when nothing matches', () => {
    renderPalette({ defaultOpen: true });
    typeQuery('qqqqzz');
    expect(optionTitles()).toHaveLength(0);
    expect(document.body.textContent).toContain('No commands match');
  });

  it('moves the active option with the arrow keys', () => {
    renderPalette({ defaultOpen: true });
    const input = screenInput();
    const first = input.getAttribute('aria-activedescendant');

    pressKey(input, 'ArrowDown');
    const second = input.getAttribute('aria-activedescendant');
    expect(second).not.toBe(first);

    pressKey(input, 'ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(first);
  });

  it('runs the active command on Enter and closes', () => {
    renderPalette({ defaultOpen: true });
    pressKey(screenInput(), 'Enter');
    expect(pushMock).toHaveBeenCalledWith('/dashboard/overview');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('runs the highlighted command after arrowing to it', () => {
    renderPalette({ defaultOpen: true });
    const input = screenInput();
    // First "Go to" entry is Overview; arrow down to Agents.
    pressKey(input, 'ArrowDown');
    pressKey(input, 'Enter');
    expect(pushMock).toHaveBeenCalledWith('/dashboard/agents');
  });

  it('hides permission-gated commands when the role lacks them', () => {
    canMock.mockImplementation((permission: string) => permission !== 'agent:read');
    renderPalette({ defaultOpen: true });
    const titles = optionTitles();
    expect(titles.some((t) => t.includes('Go to Agents'))).toBe(false);
    expect(titles.some((t) => t.includes('Go to Overview'))).toBe(true);
  });

  it('keeps Tab inside the dialog (focus trap)', () => {
    renderPalette({ defaultOpen: true });
    const input = screenInput();
    const option = document.querySelector<HTMLElement>('[role="option"]');
    expect(option).not.toBeNull();

    // A click can land focus on an option (tabindex="-1")…
    act(() => option!.focus());
    expect(document.activeElement).toBe(option);

    // …and Tab hands focus back to the input instead of escaping.
    pressKey(option!, 'Tab');
    expect(document.activeElement).toBe(input);
  });
});

// ── component: merchant directory ────────────────────────────────────────────

describe('CommandPalette — merchant directory', () => {
  it('loads merchants once on first open and lists them', async () => {
    renderPalette();
    await act(async () => {
      pressKey(window, 'k', { ctrlKey: true });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMerchantsMock).toHaveBeenCalledTimes(1);
    expect(optionTitles().some((t) => t.includes('Amazon'))).toBe(true);

    // Closing and reopening must not refetch.
    pressKey(window, 'Escape');
    await act(async () => {
      pressKey(window, 'k', { ctrlKey: true });
    });
    expect(fetchMerchantsMock).toHaveBeenCalledTimes(1);
  });

  it('jumps to the merchants page when a merchant is chosen', async () => {
    renderPalette({ defaultOpen: true });
    await act(async () => {
      await Promise.resolve();
    });
    const merchant = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Amazon'),
    );
    expect(merchant).toBeDefined();
    act(() => {
      (merchant as HTMLButtonElement).click();
    });
    expect(pushMock).toHaveBeenCalledWith('/dashboard/merchants');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('stays usable when the directory fails to load', async () => {
    fetchMerchantsMock.mockRejectedValue(new Error('offline'));
    renderPalette({ defaultOpen: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(optionTitles().some((t) => t.includes('Go to Overview'))).toBe(true);
    expect(optionTitles().some((t) => t.includes('Amazon'))).toBe(false);
  });
});
