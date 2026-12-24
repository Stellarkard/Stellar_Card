// ⌘K command palette. Global navigation + quick actions, with fuzzy
// matching across a small fixed menu, every loaded agent and order, and
// the merchant directory. Closes on Enter, Escape, or a click outside.
//
// Accessibility: the panel is a modal dialog with a combobox input
// (aria-activedescendant drives the active option, focus never leaves the
// input), a real focus trap for Tab/Shift+Tab, and a blurred backdrop so
// the page behind reads as inert.

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useDashboard } from '../_lib/DashboardProvider';
import { usePermissions } from '../_lib/usePermissions';
import { applyTheme, loadTheme, saveTheme, type Theme } from '../_ui/theme';
import { fetchMerchants, logout } from '../_lib/api';
import type { Permission } from '../_lib/permissions';
import type { EnabledMerchant } from '../_lib/types';

export interface Command {
  id: string;
  title: string;
  hint?: string;
  section: 'Go to' | 'Agents' | 'Orders' | 'Merchants' | 'Actions';
  run: () => void;
  permission?: Permission;
}

/** Elements the focus trap cycles between while the dialog is open. */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Fuzzy subsequence match: every character of `query` must appear in
 * `text` in order. Returns a score (higher is better) or `null` when the
 * query does not match. Consecutive characters and word starts score
 * higher, and shorter haystacks win ties, so "ovw" finds "Overview" and
 * ranks exact-ish prefixes above loose mid-string hits.
 *
 * Pure — exported for unit tests.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let lastMatch = -1;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      let bonus = 1;
      if (ti === lastMatch + 1) bonus += 2; // consecutive run
      if (ti === 0 || /[\s/._-]/.test(t[ti - 1])) bonus += 3; // word start
      score += bonus;
      lastMatch = ti;
      qi++;
    }
  }
  if (qi < q.length) return null;
  return score - t.length * 0.01; // prefer tighter matches on ties
}

/**
 * Score one command against a query across its searchable fields. The
 * title outranks the hint, which outranks the section label, so a title
 * hit always beats a hit that only matches a category name.
 *
 * Pure — exported for unit tests.
 */
export function scoreCommand(
  query: string,
  cmd: Pick<Command, 'title' | 'hint' | 'section'>,
): number | null {
  if (!query.trim()) return 0;
  const fields: Array<[string, number]> = [
    [cmd.title, 1],
    [cmd.hint ?? '', 0.8],
    [cmd.section, 0.5],
  ];
  let best: number | null = null;
  for (const [text, weight] of fields) {
    const score = fuzzyScore(query, text);
    if (score === null) continue;
    const weighted = score * weight;
    if (best === null || weighted > best) best = weighted;
  }
  return best;
}

/**
 * Filter `commands` to the fuzzy matches for `query`, best match first.
 * Sections keep their original relative order (so the grouped list stays
 * contiguous — the cursor indexes the flattened groups), and ties keep
 * the original command order. An empty query returns everything as-is.
 *
 * Pure — exported for unit tests.
 */
export function rankCommands<T extends Pick<Command, 'title' | 'hint' | 'section'>>(
  commands: readonly T[],
  query: string,
): T[] {
  const q = query.trim();
  if (!q) return [...commands];

  const sectionOrder = new Map<string, number>();
  for (const cmd of commands) {
    if (!sectionOrder.has(cmd.section)) sectionOrder.set(cmd.section, sectionOrder.size);
  }

  const scored: Array<{ cmd: T; score: number; sectionRank: number; index: number }> = [];
  commands.forEach((cmd, index) => {
    const score = scoreCommand(q, cmd);
    if (score === null) return;
    scored.push({ cmd, score, sectionRank: sectionOrder.get(cmd.section) ?? 0, index });
  });
  scored.sort((a, b) => a.sectionRank - b.sectionRank || b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.cmd);
}

/**
 * Arrow-key cursor movement, clamped to `[0, count - 1]`. Returns `null`
 * for keys that do not move the cursor so the caller can fall through to
 * its other key handling.
 *
 * Pure — exported for unit tests.
 */
export function moveCursor(key: string, cursor: number, count: number): number | null {
  if (key === 'ArrowDown') return count <= 0 ? 0 : Math.min(cursor + 1, count - 1);
  if (key === 'ArrowUp') return count <= 0 ? 0 : Math.max(cursor - 1, 0);
  return null;
}

export interface CommandPaletteProps {
  /** Start open without a key press — used by the Storybook story. */
  defaultOpen?: boolean;
}

export function CommandPalette({ defaultOpen = false }: CommandPaletteProps) {
  const router = useRouter();
  const { agents, orders } = useDashboard();
  const perms = usePermissions();
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [merchants, setMerchants] = useState<EnabledMerchant[] | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const merchantFetchAttempted = useRef(false);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setCursor(0);
  }, []);

  // ⌘K / Ctrl+K toggles the palette, Escape closes it from anywhere in
  // the dialog (the input also handles Escape, but focus may be on an
  // option or the trap may have moved it). `?` opens the keyboard-
  // shortcut overlay once we build one; for now it just opens the palette.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
        return;
      }
      if (open && e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
      if (!inEditable && !open) {
        // `g` prefix shortcuts: g + a = agents, g + o = orders, etc.
        if (e.key === 'g') {
          e.preventDefault();
          const handler = (evt: KeyboardEvent) => {
            window.removeEventListener('keydown', handler);
            const map: Record<string, string> = {
              o: '/dashboard/overview',
              a: '/dashboard/agents',
              r: '/dashboard/orders',
              p: '/dashboard/approvals',
              n: '/dashboard/analytics',
              m: '/dashboard/merchants',
              s: '/dashboard/settings',
              d: '/dashboard/developer',
              l: '/dashboard/alerts',
              u: '/dashboard/audit',
            };
            const path = map[evt.key.toLowerCase()];
            if (path) router.push(path);
          };
          window.addEventListener('keydown', handler, { once: true });
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [router, open, close]);

  // The merchant directory is fetched once, on first open, and cached for
  // the session. A failed fetch leaves the palette without the Merchants
  // section rather than retrying on every open.
  useEffect(() => {
    if (!open || merchantFetchAttempted.current) return;
    merchantFetchAttempted.current = true;
    let alive = true;
    fetchMerchants()
      .then((d) => {
        if (alive) setMerchants(d.merchants);
      })
      .catch(() => {
        // Directory unavailable — the rest of the palette still works.
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const baseCommands = useMemo<Command[]>(
    () => [
      {
        id: 'nav-overview',
        title: 'Go to Overview',
        hint: 'g o',
        section: 'Go to',
        run: () => router.push('/dashboard/overview'),
        permission: 'dashboard:read',
      },
      {
        id: 'nav-agents',
        title: 'Go to Agents',
        hint: 'g a',
        section: 'Go to',
        run: () => router.push('/dashboard/agents'),
        permission: 'agent:read',
      },
      {
        id: 'nav-orders',
        title: 'Go to Orders',
        hint: 'g r',
        section: 'Go to',
        run: () => router.push('/dashboard/orders'),
        permission: 'order:read',
      },
      {
        id: 'nav-approvals',
        title: 'Go to Approvals',
        hint: 'g p',
        section: 'Go to',
        run: () => router.push('/dashboard/approvals'),
        permission: 'approval:read',
      },
      {
        id: 'nav-analytics',
        title: 'Go to Analytics',
        hint: 'g n',
        section: 'Go to',
        run: () => router.push('/dashboard/analytics'),
        permission: 'dashboard:read',
      },
      {
        id: 'nav-alerts',
        title: 'Go to Alerts',
        hint: 'g l',
        section: 'Go to',
        run: () => router.push('/dashboard/alerts'),
        permission: 'alert:read',
      },
      {
        id: 'nav-audit',
        title: 'Go to Audit log',
        hint: 'g u',
        section: 'Go to',
        run: () => router.push('/dashboard/audit'),
        permission: 'audit:read',
      },
      {
        id: 'nav-developer',
        title: 'Go to Developer',
        hint: 'g d',
        section: 'Go to',
        run: () => router.push('/dashboard/developer'),
        permission: 'webhook:read',
      },
      {
        id: 'nav-settings',
        title: 'Go to Settings',
        hint: 'g s',
        section: 'Go to',
        run: () => router.push('/dashboard/settings'),
      },
      {
        id: 'action-new-agent',
        title: 'Create new agent',
        section: 'Actions',
        run: () => router.push('/dashboard/agents?new=1'),
        permission: 'agent:create',
      },
      {
        id: 'action-toggle-theme',
        title: 'Cycle theme (dark → light → system)',
        section: 'Actions',
        run: () => {
          const current = loadTheme();
          const next: Theme =
            current === 'dark' ? 'light' : current === 'light' ? 'system' : 'dark';
          saveTheme(next);
          applyTheme(next);
        },
      },
      {
        id: 'action-feedback',
        title: 'Send feedback',
        section: 'Actions',
        run: () => router.push('/dashboard/feedback'),
      },
      {
        id: 'action-logout',
        title: 'Sign out',
        section: 'Actions',
        run: async () => {
          await logout();
          router.push('/');
        },
      },
    ],
    [router],
  );

  const dynamicCommands = useMemo<Command[]>(() => {
    const agentCmds: Command[] = agents.slice(0, 30).map((a) => ({
      id: `agent-${a.id}`,
      title: a.label || 'Unnamed agent',
      hint: a.id.slice(0, 8),
      section: 'Agents',
      run: () => router.push(`/dashboard/agents/${a.id}`),
      permission: 'agent:read',
    }));
    const orderCmds: Command[] = orders.slice(0, 20).map((o) => ({
      id: `order-${o.id}`,
      title: `Order ${o.id.slice(0, 8)}`,
      hint: `$${o.amount_usdc} · ${o.status}`,
      section: 'Orders',
      run: () => router.push(`/dashboard/orders?open=${o.id}`),
      permission: 'order:read',
    }));
    return [...agentCmds, ...orderCmds];
  }, [agents, orders, router]);

  const merchantCommands = useMemo<Command[]>(() => {
    if (!merchants) return [];
    return merchants.slice(0, 20).map((m) => ({
      id: `merchant-${m.id}`,
      title: m.name,
      hint: `${m.country} · ${m.currency}`,
      section: 'Merchants' as const,
      run: () => router.push('/dashboard/merchants'),
    }));
  }, [merchants, router]);

  const results = useMemo(() => {
    const all = [...baseCommands, ...dynamicCommands, ...merchantCommands].filter(
      (c) => !c.permission || perms.can(c.permission),
    );
    return rankCommands(all, query);
  }, [query, baseCommands, dynamicCommands, merchantCommands, perms]);

  // Group results by section for the dropdown. rankCommands keeps section
  // order intact, so flattening the groups reproduces `results` exactly —
  // the cursor, Enter, and aria-activedescendant all index this list.
  const grouped = useMemo(() => {
    const map = new Map<string, Command[]>();
    for (const r of results) {
      const arr = map.get(r.section) || [];
      arr.push(r);
      map.set(r.section, arr);
    }
    return map;
  }, [results]);
  const flatResults = useMemo(() => Array.from(grouped.values()).flat(), [grouped]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  function handleKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape') {
      close();
      return;
    }
    const next = moveCursor(e.key, cursor, flatResults.length);
    if (next !== null) {
      e.preventDefault();
      setCursor(next);
      return;
    }
    if (e.key === 'Enter') {
      const cmd = flatResults[cursor];
      if (cmd) {
        cmd.run();
        close();
      }
    }
  }

  // Focus trap: Tab and Shift+Tab wrap inside the dialog instead of
  // escaping to the page behind. Options carry tabindex="-1" (the
  // combobox keeps focus on the input and drives selection through
  // aria-activedescendant), so focus resting on an option — e.g. after a
  // click — is not in the tab order and gets redirected to the input
  // rather than allowed to fall out of the dialog.
  function handleDialogKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Tab') return;
    const root = dialogRef.current;
    if (!root) return;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const inside = active !== null && root.contains(active);
    const inTabOrder = active !== null && focusables.includes(active);
    if (e.shiftKey) {
      if (!inside || !inTabOrder || active === first) {
        e.preventDefault();
        last.focus();
      }
    } else if (!inside || !inTabOrder || active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  if (!open) return null;

  let runningIndex = 0;

  return (
    <div
      role="presentation"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.55)',
        // Backdrop blur so the page behind reads as inert — the visual
        // half of the modal contract (aria-modal is the AT half).
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '10vh',
        zIndex: 80,
      }}
      onClick={close}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={handleDialogKeyDown}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(560px, 92vw)',
          background: 'var(--surface)',
          border: '1px solid var(--border-strong)',
          borderRadius: 12,
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.55)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-listbox"
          aria-autocomplete="list"
          aria-label="Type a command or search"
          aria-activedescendant={
            flatResults[cursor] ? `command-option-${flatResults[cursor].id}` : undefined
          }
          placeholder="Type a command or search…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKey}
          style={{
            width: '100%',
            padding: '1rem 1.25rem',
            background: 'transparent',
            border: 'none',
            outline: 'none',
            fontSize: '0.85rem',
            color: 'var(--fg)',
            borderBottom: '1px solid var(--border)',
          }}
        />
        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label="Commands"
          style={{
            maxHeight: '55vh',
            overflowY: 'auto',
          }}
        >
          {flatResults.length === 0 ? (
            <div
              style={{
                padding: '1.75rem',
                textAlign: 'center',
                color: 'var(--fg-dim)',
                fontSize: '0.78rem',
              }}
            >
              No commands match &quot;{query}&quot;
            </div>
          ) : (
            Array.from(grouped.entries()).map(([section, cmds]) => (
              <div key={section} role="group" aria-label={section}>
                <div
                  style={{
                    fontSize: '0.62rem',
                    textTransform: 'uppercase',
                    letterSpacing: '0.08em',
                    color: 'var(--fg-dim)',
                    padding: '0.6rem 1.25rem 0.35rem',
                  }}
                >
                  {section}
                </div>
                {cmds.map((c) => {
                  const idx = runningIndex++;
                  const active = idx === cursor;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      id={`command-option-${c.id}`}
                      aria-selected={active}
                      tabIndex={-1}
                      onMouseEnter={() => setCursor(idx)}
                      onClick={() => {
                        c.run();
                        close();
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        width: '100%',
                        padding: '0.6rem 1.25rem',
                        background: active ? 'var(--surface-hover)' : 'transparent',
                        border: 'none',
                        color: 'var(--fg)',
                        fontSize: '0.8rem',
                        cursor: 'pointer',
                        textAlign: 'left',
                        gap: '0.75rem',
                      }}
                    >
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {c.title}
                      </span>
                      {c.hint && (
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '0.64rem',
                            color: 'var(--fg-dim)',
                            padding: '0.1rem 0.4rem',
                            border: '1px solid var(--border)',
                            borderRadius: 4,
                          }}
                        >
                          {c.hint}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
        <div
          style={{
            padding: '0.55rem 1.25rem',
            fontSize: '0.66rem',
            color: 'var(--fg-dim)',
            borderTop: '1px solid var(--border)',
            display: 'flex',
            gap: '1rem',
          }}
        >
          <span>
            <KbdKey>↑↓</KbdKey> navigate
          </span>
          <span>
            <KbdKey>↵</KbdKey> run
          </span>
          <span>
            <KbdKey>esc</KbdKey> close
          </span>
          <span style={{ marginLeft: 'auto' }}>
            <KbdKey>⌘</KbdKey>
            <KbdKey>K</KbdKey> anywhere
          </span>
        </div>
      </div>
    </div>
  );
}

function KbdKey({ children }: { children: React.ReactNode }) {
  return (
    <span
      style={{
        fontFamily: 'var(--font-mono)',
        padding: '0.05rem 0.35rem',
        border: '1px solid var(--border)',
        borderRadius: 3,
        background: 'var(--surface-2)',
        marginRight: 3,
      }}
    >
      {children}
    </span>
  );
}
