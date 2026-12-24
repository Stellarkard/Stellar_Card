// Client-side CSV / JSON export of the (filtered) orders table (#856).
//
// Everything here is pure except `downloadExport`, so the formatting and
// the CSV formula-injection protection are unit-testable.
//
// Merchant: orders have no separate merchant column; `card_brand` is the
// merchant product that was bought, so it is exported as `merchant`.

import { parseTimestamp } from '../_lib/format';
import type { Order } from '../_lib/types';

export type ExportFormat = 'csv' | 'json';

export interface ExportRow {
  id: string;
  /** ISO 8601, UTC. */
  timestamp: string;
  amount_usdc: string;
  status: string;
  merchant: string;
  agent: string;
  payment_asset: string;
  stellar_txid: string;
}

/** Column order and CSV header names. */
export const EXPORT_COLUMNS: ReadonlyArray<{ key: keyof ExportRow; header: string }> = [
  { key: 'id', header: 'Order ID' },
  { key: 'timestamp', header: 'Timestamp' },
  { key: 'amount_usdc', header: 'Amount (USDC)' },
  { key: 'status', header: 'Status' },
  { key: 'merchant', header: 'Merchant' },
  { key: 'agent', header: 'Agent' },
  { key: 'payment_asset', header: 'Payment asset' },
  { key: 'stellar_txid', header: 'Stellar txid' },
];

const MIME: Record<ExportFormat, string> = {
  csv: 'text/csv;charset=utf-8',
  json: 'application/json;charset=utf-8',
};

function isoTimestamp(createdAt: string | null | undefined): string {
  const ms = parseTimestamp(createdAt);
  // An unreadable timestamp is exported as it came, not as "Invalid Date".
  return Number.isFinite(ms) ? new Date(ms).toISOString() : (createdAt ?? '');
}

export function toExportRow(order: Order): ExportRow {
  return {
    id: order.id ?? '',
    timestamp: isoTimestamp(order.created_at),
    amount_usdc: order.amount_usdc ?? '',
    status: order.status ?? '',
    merchant: order.card_brand ?? '',
    agent: order.api_key_label || order.api_key_id || '',
    payment_asset: order.payment_asset ?? '',
    stellar_txid: order.stellar_txid ?? '',
  };
}

/**
 * A spreadsheet treats a cell that starts with `=`, `+`, `-` or `@` (or a tab
 * or carriage return, optionally after spaces) as a formula, so an attacker
 * who controls an agent name could run code on a finance user's machine.
 * Prefixing a single quote makes it plain text (OWASP CSV injection guidance).
 */
const FORMULA_START = /^[\t\r ]*[=+\-@]|^[\t\r]/;

export function neutralizeFormula(value: string): string {
  return FORMULA_START.test(value) ? `'${value}` : value;
}

/** One CSV field: formula-neutralized, then quoted per RFC 4180 when needed. */
export function sanitizeCsvField(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = neutralizeFormula(text);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** RFC 4180: CRLF line endings, a header row, and no trailing blank line issues. */
export function ordersToCsv(orders: readonly Order[]): string {
  const lines = [EXPORT_COLUMNS.map((c) => sanitizeCsvField(c.header)).join(',')];
  for (const order of orders) {
    const row = toExportRow(order);
    lines.push(EXPORT_COLUMNS.map((c) => sanitizeCsvField(row[c.key])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** Pretty-printed JSON with a small envelope so a file says when and what it holds. */
export function ordersToJson(orders: readonly Order[], now: Date = new Date()): string {
  return JSON.stringify(
    { exported_at: now.toISOString(), count: orders.length, orders: orders.map(toExportRow) },
    null,
    2,
  );
}

/** `orders-export-YYYY-MM-DD.csv`, using the user's local date. */
export function exportFilename(format: ExportFormat, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `orders-export-${date}.${format}`;
}

export interface BuiltExport {
  filename: string;
  mimeType: string;
  content: string;
  count: number;
}

export function buildExport(
  orders: readonly Order[],
  format: ExportFormat,
  now: Date = new Date(),
): BuiltExport {
  return {
    filename: exportFilename(format, now),
    mimeType: MIME[format],
    content: format === 'csv' ? ordersToCsv(orders) : ordersToJson(orders, now),
    count: orders.length,
  };
}

/**
 * Starts a browser download. A UTF-8 byte order mark is added to CSV so
 * Excel reads accented merchant or agent names correctly.
 */
export function downloadExport(built: BuiltExport): void {
  const parts = built.mimeType.startsWith('text/csv') ? ['\uFEFF', built.content] : [built.content];
  const blob = new Blob(parts, { type: built.mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = built.filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // Revoke on the next tick so the browser has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
