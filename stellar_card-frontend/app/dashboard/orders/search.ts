// Orders search (#860): matching and highlighting, kept free of React so the
// behaviour is unit-testable.
//
// An order matches when the query appears (case-insensitively) in its order
// ID, the agent's name, the agent's Stellar wallet address, the Stellar
// transaction hash, or the merchant. The order record has no separate
// "merchant" column; `card_brand` is the merchant product that was bought
// (see enabled-merchants.js), so that is what "merchant" means here.

import type { Order } from '../_lib/types';

export const MAX_QUERY_LENGTH = 200;

export type SearchField = 'id' | 'agent' | 'address' | 'txid' | 'merchant';

export interface SearchContext {
  /** Agent's display name when the order row has none. */
  agentLabel?: string | null;
  /** The agent's Stellar wallet address, looked up from the agents list. */
  walletAddress?: string | null;
}

/** Trims, caps the length, and lower-cases. An empty result means "no filter". */
export function normalizeQuery(raw: string): string {
  return raw.trim().slice(0, MAX_QUERY_LENGTH).toLowerCase();
}

function fieldValues(order: Order, ctx: SearchContext): Array<[SearchField, string]> {
  return [
    ['id', order.id ?? ''],
    ['agent', order.api_key_label || ctx.agentLabel || ''],
    ['address', ctx.walletAddress ?? ''],
    ['txid', order.stellar_txid ?? ''],
    ['merchant', order.card_brand ?? ''],
  ];
}

/** Which fields contain the query. Empty for an empty query. */
export function matchedFields(
  order: Order,
  rawQuery: string,
  ctx: SearchContext = {},
): SearchField[] {
  const q = normalizeQuery(rawQuery);
  if (!q) return [];
  return fieldValues(order, ctx)
    .filter(([, value]) => value.toLowerCase().includes(q))
    .map(([field]) => field);
}

export function orderMatchesQuery(
  order: Order,
  rawQuery: string,
  ctx: SearchContext = {},
): boolean {
  if (!normalizeQuery(rawQuery)) return true;
  return matchedFields(order, rawQuery, ctx).length > 0;
}

export interface TextSegment {
  text: string;
  match: boolean;
}

/**
 * Splits `text` into plain and matching pieces for highlighting. Plain
 * string search, not a regex, so characters like `.` or `(` in the query are
 * just text. Returns one plain segment when there is nothing to highlight.
 */
export function splitMatches(text: string, rawQuery: string): TextSegment[] {
  const q = normalizeQuery(rawQuery);
  if (!q || !text) return [{ text, match: false }];

  const lower = text.toLowerCase();
  // Some characters change length when lower-cased, which would shift every
  // index. Rather than highlight the wrong characters, do not highlight.
  if (lower.length !== text.length) return [{ text, match: false }];

  const segments: TextSegment[] = [];
  let cursor = 0;
  let at = lower.indexOf(q, cursor);
  while (at !== -1) {
    if (at > cursor) segments.push({ text: text.slice(cursor, at), match: false });
    segments.push({ text: text.slice(at, at + q.length), match: true });
    cursor = at + q.length;
    at = lower.indexOf(q, cursor);
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false });
  return segments.length > 0 ? segments : [{ text, match: false }];
}

/**
 * A short excerpt of `text` around the first match, with ellipses, for fields
 * that are too long to show in a table cell (a 64 character transaction hash
 * or a 56 character wallet address). Null when there is no match.
 */
export function snippetAround(text: string, rawQuery: string, radius = 6): string | null {
  const q = normalizeQuery(rawQuery);
  if (!q || !text) return null;
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return null;
  const at = lower.indexOf(q);
  if (at === -1) return null;
  const start = Math.max(0, at - radius);
  const end = Math.min(text.length, at + q.length + radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export const SEARCH_FIELD_LABELS: Record<SearchField, string> = {
  id: 'order ID',
  agent: 'agent',
  address: 'wallet address',
  txid: 'transaction hash',
  merchant: 'merchant',
};
