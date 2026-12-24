// Unit tests for the notification bell helpers (issue #850).

import { describe, it, expect } from 'vitest';
import {
  buildNotifications,
  firingSeverity,
  mergeIds,
  parseIdList,
  unreadCount,
  visibleNotifications,
} from './notifications';
import type { AlertFiring } from './types';

function firing(over: Partial<AlertFiring> & { id: number }): AlertFiring {
  return {
    rule_id: 'r1',
    rule_name: 'Spend alert',
    kind: 'spend',
    fired_at: '2026-12-18T10:00:00Z',
    context: {},
    notified: false,
    ...over,
  };
}

describe('firingSeverity', () => {
  it('uses a known severity from context', () => {
    expect(firingSeverity(firing({ id: 1, context: { severity: 'critical' } }))).toBe('critical');
    expect(firingSeverity(firing({ id: 1, context: { severity: 'warning' } }))).toBe('warning');
  });

  it('defaults to info for unknown, missing or non-string severities', () => {
    expect(firingSeverity(firing({ id: 1, context: {} }))).toBe('info');
    expect(firingSeverity(firing({ id: 1, context: { severity: 'urgent' } }))).toBe('info');
    expect(firingSeverity(firing({ id: 1, context: { severity: 3 } }))).toBe('info');
  });
});

describe('buildNotifications', () => {
  it('lists approvals first as warnings, then alerts newest first', () => {
    const items = buildNotifications(
      [{ id: 'a1', api_key_label: 'agent-x', amount_usdc: '12.50', agent_note: 'top up' }],
      [
        firing({ id: 1, fired_at: '2026-12-18T09:00:00Z' }),
        firing({ id: 2, fired_at: '2026-12-18T11:00:00Z', context: { severity: 'critical' } }),
      ],
    );
    expect(items.map((i) => i.key)).toEqual(['approval:a1', 'firing:2', 'firing:1']);
    expect(items[0]).toMatchObject({
      title: 'Approval · agent-x',
      detail: '$12.50 — top up',
      severity: 'warning',
      href: '/dashboard/approvals',
    });
    expect(items[1]).toMatchObject({ severity: 'critical', href: '/dashboard/alerts' });
  });

  it('falls back to safe labels when the key label or rule name is missing', () => {
    const items = buildNotifications(
      [{ id: 9, api_key_label: null, amount_usdc: '1.00', agent_note: null }],
      [firing({ id: 3, rule_name: null, kind: null })],
    );
    expect(items[0].title).toBe('Approval · unknown key');
    expect(items[0].detail).toBe('$1.00');
    expect(items[1].title).toBe('Alert fired');
    expect(items[1].detail).toBeNull();
  });

  it('gives an unparseable fired_at the oldest sort position instead of NaN', () => {
    const items = buildNotifications(
      [],
      [firing({ id: 1, fired_at: 'not a date' }), firing({ id: 2, fired_at: '2026-12-18T00:00:00Z' })],
    );
    expect(items.map((i) => i.key)).toEqual(['firing:2', 'firing:1']);
  });

  it('returns nothing when there are no approvals and no alerts', () => {
    expect(buildNotifications([], [])).toEqual([]);
  });
});

describe('visibleNotifications and unreadCount', () => {
  const items = buildNotifications(
    [{ id: 'a', amount_usdc: '1' }],
    [firing({ id: 1 }), firing({ id: 2 })],
  );

  it('hides cleared items', () => {
    const visible = visibleNotifications(items, new Set(['firing:1']));
    expect(visible.map((i) => i.key)).toEqual(['approval:a', 'firing:2']);
  });

  it('counts only visible items that are not read', () => {
    const visible = visibleNotifications(items, new Set(['firing:1']));
    expect(unreadCount(visible, new Set(['approval:a']))).toBe(1);
    expect(unreadCount(visible, new Set())).toBe(2);
  });

  it('counts nothing as unread once everything is read', () => {
    const all = new Set(items.map((i) => i.key));
    expect(unreadCount(items, all)).toBe(0);
  });
});

describe('parseIdList', () => {
  it('reads a JSON array of strings', () => {
    expect(parseIdList('["a","b"]')).toEqual(['a', 'b']);
  });

  it('reads anything malformed or non-string as empty', () => {
    expect(parseIdList(null)).toEqual([]);
    expect(parseIdList('{bad')).toEqual([]);
    expect(parseIdList('"a"')).toEqual([]);
    expect(parseIdList('[1, "a", null]')).toEqual(['a']);
  });
});

describe('mergeIds', () => {
  it('de-duplicates while keeping order', () => {
    expect(mergeIds(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('keeps only the most recent 200 ids so storage stays bounded', () => {
    const existing = Array.from({ length: 200 }, (_, i) => `old-${i}`);
    const merged = mergeIds(existing, ['new-1', 'new-2']);
    expect(merged).toHaveLength(200);
    expect(merged.at(-1)).toBe('new-2');
    expect(merged).not.toContain('old-0');
  });
});
