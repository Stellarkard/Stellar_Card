// Pure helpers for the header notification bell (issue #850). Kept free of
// React and browser APIs so they can be unit tested under the node project.

import type { AlertFiring } from './types';

export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface NotificationItem {
  /** Stable across polls, used for read / cleared state. */
  key: string;
  title: string;
  detail: string | null;
  severity: NotificationSeverity;
  href: string;
  /** Epoch ms, used to sort alerts newest first. Approvals sort above alerts. */
  at: number;
}

export interface ApprovalInput {
  id: number | string;
  api_key_label?: string | null;
  amount_usdc: string;
  agent_note?: string | null;
}

export const READ_STORAGE_KEY = 'stellar_card.notifications.read';
export const CLEARED_STORAGE_KEY = 'stellar_card.notifications.cleared';

// Cap what we persist so the stored lists cannot grow without limit.
const MAX_STORED_IDS = 200;

const SEVERITIES: readonly NotificationSeverity[] = ['info', 'warning', 'critical'];

/** Alerts carry severity in their context when the rule sets it; default info. */
export function firingSeverity(firing: AlertFiring): NotificationSeverity {
  const raw = firing.context?.severity;
  return typeof raw === 'string' && (SEVERITIES as readonly string[]).includes(raw)
    ? (raw as NotificationSeverity)
    : 'info';
}

export function buildNotifications(
  approvals: readonly ApprovalInput[],
  firings: readonly AlertFiring[],
): NotificationItem[] {
  // Approvals need action, so they show as warnings.
  const approvalItems: NotificationItem[] = approvals.map((a) => ({
    key: `approval:${a.id}`,
    title: `Approval · ${a.api_key_label || 'unknown key'}`,
    detail: a.agent_note ? `$${a.amount_usdc} — ${a.agent_note}` : `$${a.amount_usdc}`,
    severity: 'warning',
    href: '/dashboard/approvals',
    at: Number.MAX_SAFE_INTEGER,
  }));

  const firingItems: NotificationItem[] = firings
    .map((f) => ({
      key: `firing:${f.id}`,
      title: f.rule_name || 'Alert fired',
      detail: f.kind,
      severity: firingSeverity(f),
      href: '/dashboard/alerts',
      at: Date.parse(f.fired_at) || 0,
    }))
    .sort((x, y) => y.at - x.at);

  return [...approvalItems, ...firingItems];
}

/** Items the user has not cleared. Clearing hides an item but keeps no history. */
export function visibleNotifications(
  items: readonly NotificationItem[],
  cleared: ReadonlySet<string>,
): NotificationItem[] {
  return items.filter((item) => !cleared.has(item.key));
}

export function unreadCount(items: readonly NotificationItem[], read: ReadonlySet<string>): number {
  return items.reduce((n, item) => (read.has(item.key) ? n : n + 1), 0);
}

/** Parses a stored id list. Anything that is not a JSON array of strings reads as empty. */
export function parseIdList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

/** Merges new ids into a stored list, keeping the most recent MAX_STORED_IDS. */
export function mergeIds(existing: readonly string[], added: readonly string[]): string[] {
  const merged = [...new Set([...existing, ...added])];
  return merged.slice(-MAX_STORED_IDS);
}
