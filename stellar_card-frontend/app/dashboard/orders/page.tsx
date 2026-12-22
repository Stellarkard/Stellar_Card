// Orders — fleet-wide order history with filters, presets, column
// sorting, copy-to-clipboard, retry for failed orders, and a detail
// drawer that shows the full lifecycle for one order.

'use client';

import { useCallback, useEffect, useMemo, useState, Suspense } from 'react';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import { useDashboard } from '../_lib/DashboardProvider';
import { Card } from '../_ui/Card';
import { Button } from '../_ui/Button';
import { Modal } from '../_ui/Modal';
import { Drawer } from '../_ui/Drawer';
import { OrderStatusPill } from '../_ui/OrderStatusPill';
import { FilterChip } from '../_ui/FilterChip';
import { PageContainer } from '../_ui/PageContainer';
import { PageHeader } from '../_ui/PageHeader';
import { useToast } from '../_ui/Toast';
import { EmptyState } from '../../components/EmptyState';
import { CopyButton } from '../../components/CopyButton';
import { formatUsd, parseTimestamp, timeAgo } from '../_lib/format';
import { IN_FLIGHT_ORDER_STATUSES } from '../_lib/constants';
import { retryOrderFulfillment } from '../_lib/api';
import { useDebouncedSearch } from '../_lib/useDebouncedSearch';
import type { Order } from '../_lib/types';
import {
  isValidSortColumn,
  isValidSortOrder,
  nextSortState,
  sortOrders,
  type SortColumn,
  type SortOrder,
} from './sort';
import { useLiveOrders } from './useLiveOrders';
import { LiveIndicator } from './LiveIndicator';
import { OrdersSearchInput } from './OrdersSearchInput';
import { Highlight } from './Highlight';
import { ExportMenu } from './ExportMenu';
import { buildExport, downloadExport, type ExportFormat } from './export';
import {
  SEARCH_FIELD_LABELS,
  matchedFields,
  normalizeQuery,
  orderMatchesQuery,
  snippetAround,
} from './search';

type Preset = 'all' | 'failed_today' | 'in_flight' | 'delivered_7d' | 'refunded';

const ROWS_PER_PAGE = 50;

const SORT_LABELS: Record<SortColumn, string> = {
  created_at: 'When',
  amount_usdc: 'Amount',
  status: 'Status',
};

function OrdersPageInner() {
  const { agents } = useDashboard();
  // Orders with live status changes applied (#859), plus the connection
  // state and which badges should pulse.
  const { orders, connection, flashes } = useLiveOrders();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { push } = useToast();

  // Typing is instant; the filter runs on the query 300ms after the last
  // keystroke (#860).
  const { input, query, setInput, clear: clearSearch, flush: applySearchNow } = useDebouncedSearch();
  const [preset, setPreset] = useState<Preset>('all');
  const [selected, setSelected] = useState<Order | null>(null);
  const [now] = useState(() => Date.now());
  const [page, setPage] = useState(0);

  const sortParam = searchParams.get('sort');
  const orderParam = searchParams.get('order');
  const sortColumn: SortColumn | null = isValidSortColumn(sortParam) ? sortParam : null;
  const sortOrder: SortOrder | null = isValidSortOrder(orderParam) ? orderParam : null;

  const applySort = useCallback(
    (column: SortColumn) => {
      const next = nextSortState(column, sortColumn, sortOrder);
      const params = new URLSearchParams(searchParams.toString());
      if (next.sort && next.order) {
        params.set('sort', next.sort);
        params.set('order', next.order);
      } else {
        params.delete('sort');
        params.delete('order');
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [sortColumn, sortOrder, searchParams, router, pathname],
  );

  // Reset to first page when filters change
  const handlePresetChange = (p: Preset) => { setPreset(p); setPage(0); };
  // A new query shows results from the first page.
  useEffect(() => {
    setPage(0);
  }, [query]);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const searchContext = useCallback(
    (o: Order) => {
      const agent = agentsById.get(o.api_key_id);
      return { agentLabel: agent?.label ?? null, walletAddress: agent?.wallet_public_key ?? null };
    },
    [agentsById],
  );

  const filtered = useMemo(() => {
    const DAY = 86_400_000;
    let list = orders;
    switch (preset) {
      case 'failed_today':
        list = list.filter(
          (o) => o.status === 'failed' && now - parseTimestamp(o.created_at) < DAY,
        );
        break;
      case 'in_flight':
        list = list.filter((o) => IN_FLIGHT_ORDER_STATUSES.has(o.status));
        break;
      case 'delivered_7d':
        list = list.filter(
          (o) => o.status === 'delivered' && now - parseTimestamp(o.created_at) < 7 * DAY,
        );
        break;
      case 'refunded':
        list = list.filter((o) => o.status === 'refunded' || o.status === 'refund_pending');
        break;
    }
    if (normalizeQuery(query)) {
      list = list.filter((o) => orderMatchesQuery(o, query, searchContext(o)));
    }
    return sortOrders(list, sortColumn, sortOrder);
  }, [orders, query, preset, now, sortColumn, sortOrder, searchContext]);

  const totalPages = Math.ceil(filtered.length / ROWS_PER_PAGE);
  const paginated = filtered.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE);

  const counts = useMemo(() => {
    const DAY = 86_400_000;
    return {
      all: orders.length,
      failed_today: orders.filter(
        (o) => o.status === 'failed' && now - parseTimestamp(o.created_at) < DAY,
      ).length,
      in_flight: orders.filter((o) => IN_FLIGHT_ORDER_STATUSES.has(o.status)).length,
      delivered_7d: orders.filter(
        (o) => o.status === 'delivered' && now - parseTimestamp(o.created_at) < 7 * DAY,
      ).length,
      refunded: orders.filter((o) => o.status === 'refunded' || o.status === 'refund_pending')
        .length,
    };
  }, [orders, now]);

  // Exports exactly what the table is filtered to, across all pages (#856).
  const handleExport = useCallback(
    (format: ExportFormat) => {
      try {
        const built = buildExport(filtered, format);
        downloadExport(built);
        push(
          `Exported ${built.count} order${built.count === 1 ? '' : 's'} as ${format.toUpperCase()}`,
          'success',
        );
      } catch {
        push('Export failed. Please try again.', 'error');
      }
    },
    [filtered, push],
  );

  return (
    <PageContainer>
      <PageHeader
        title="Orders"
        subtitle={`${orders.length} total — ${counts.in_flight} in flight, ${counts.failed_today} failed today`}
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <LiveIndicator state={connection} />
            <ExportMenu count={filtered.length} onExport={handleExport} />
          </div>
        }
      />

      <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 220, maxWidth: 380 }}>
          <OrdersSearchInput
            value={input}
            onChange={setInput}
            onClear={clearSearch}
            onSubmit={applySearchNow}
          />
        </div>
        <FilterChip active={preset === 'all'} onClick={() => handlePresetChange('all')} count={counts.all}>
          All
        </FilterChip>
        <FilterChip
          active={preset === 'in_flight'}
          onClick={() => handlePresetChange('in_flight')}
          count={counts.in_flight}
          tone="yellow"
        >
          In flight
        </FilterChip>
        <FilterChip
          active={preset === 'delivered_7d'}
          onClick={() => handlePresetChange('delivered_7d')}
          count={counts.delivered_7d}
          tone="green"
        >
          Delivered 7d
        </FilterChip>
        <FilterChip
          active={preset === 'failed_today'}
          onClick={() => handlePresetChange('failed_today')}
          count={counts.failed_today}
          tone="red"
        >
          Failed today
        </FilterChip>
        <FilterChip
          active={preset === 'refunded'}
          onClick={() => handlePresetChange('refunded')}
          count={counts.refunded}
          tone="blue"
        >
          Refunded
        </FilterChip>
      </div>

      <Card padding={0}>
        {filtered.length === 0 ? (
          <EmptyState
            title={normalizeQuery(query) && orders.length > 0 ? 'No matching orders' : 'No orders found'}
            description={
              orders.length === 0
                ? 'Orders appear here the moment an agent creates one — live over SSE. Create a test order to get started.'
                : normalizeQuery(query)
                  ? `No orders match “${query.trim()}”. Check the spelling, or search by order ID, agent, wallet address, transaction hash or merchant.`
                  : 'No orders match your current filters. Adjust the search or create a new test order.'
            }
            action={
              normalizeQuery(query) && orders.length > 0 ? (
                <Button variant="secondary" size="sm" onClick={clearSearch}>
                  Clear search
                </Button>
              ) : (
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => router.push('/dashboard/developer')}
                  >
                    Create Order
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => window.open('https://github.com/Stellarkard/Stellar_Card#readme', '_blank', 'noreferrer')}
                  >
                    View Documentation
                  </Button>
                </div>
              )
            }
          />
        ) : (
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Agent</th>
                <SortHeader
                  label={SORT_LABELS.amount_usdc}
                  column="amount_usdc"
                  active={sortColumn === 'amount_usdc'}
                  order={sortColumn === 'amount_usdc' ? sortOrder : null}
                  onSort={applySort}
                  align="right"
                />
                <th>Asset</th>
                <SortHeader
                  label={SORT_LABELS.status}
                  column="status"
                  active={sortColumn === 'status'}
                  order={sortColumn === 'status' ? sortOrder : null}
                  onSort={applySort}
                />
                <SortHeader
                  label={SORT_LABELS.created_at}
                  column="created_at"
                  active={sortColumn === 'created_at'}
                  order={sortColumn === 'created_at' ? sortOrder : null}
                  onSort={applySort}
                />
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {paginated.map((o) => (
                <tr key={o.id} onClick={() => setSelected(o)} style={{ cursor: 'pointer' }}>
                  <td
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '0.72rem',
                      color: 'var(--fg)',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                      <Highlight text={o.id.slice(0, 8)} query={query} />
                      <CopyButton value={o.id} label="Copy order ID" />
                    </span>
                  </td>
                  <td style={{ fontSize: '0.76rem' }}>
                    <Highlight text={o.api_key_label || o.api_key_id.slice(0, 8)} query={query} />
                    <MatchNote order={o} query={query} context={searchContext(o)} />
                  </td>
                  <td
                    style={{
                      textAlign: 'right',
                      fontFamily: 'var(--font-mono)',
                      fontSize: '0.76rem',
                    }}
                  >
                    {formatUsd(o.amount_usdc)}
                  </td>
                  <td
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '0.7rem',
                      color: 'var(--fg-dim)',
                    }}
                  >
                    {o.payment_asset}
                  </td>
                  <td>
                    <OrderStatusPill status={o.status} flashKey={flashes[o.id]} />
                  </td>
                  <td style={{ color: 'var(--fg-dim)', fontSize: '0.72rem' }}>
                    {timeAgo(o.created_at)}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {o.status === 'failed' && (
                      <RetryFulfillmentButton order={o} onDone={() => push('Retry queued for fulfillment', 'success')} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {totalPages > 1 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '0.72rem',
            color: 'var(--fg-dim)',
          }}
        >
          <span>
            Showing {page * ROWS_PER_PAGE + 1}–{Math.min((page + 1) * ROWS_PER_PAGE, filtered.length)} of {filtered.length}
          </span>
          <div style={{ display: 'flex', gap: '0.4rem' }}>
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              style={{
                padding: '0.3rem 0.6rem',
                border: '1px solid var(--border)',
                borderRadius: 4,
                background: 'var(--surface)',
                color: page === 0 ? 'var(--fg-dim)' : 'var(--fg)',
                cursor: page === 0 ? 'not-allowed' : 'pointer',
                fontSize: '0.72rem',
              }}
            >
              ← Prev
            </button>
            <span style={{ padding: '0.3rem 0.5rem' }}>
              {page + 1} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={page >= totalPages - 1}
              style={{
                padding: '0.3rem 0.6rem',
                border: '1px solid var(--border)',
                borderRadius: 4,
                background: 'var(--surface)',
                color: page >= totalPages - 1 ? 'var(--fg-dim)' : 'var(--fg)',
                cursor: page >= totalPages - 1 ? 'not-allowed' : 'pointer',
                fontSize: '0.72rem',
              }}
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {selected && (
        <OrderDrawer
          // Show the live row, not the snapshot taken when it was clicked.
          order={orders.find((o) => o.id === selected.id) ?? selected}
          agentLabel={agents.find((a) => a.id === selected.api_key_id)?.label || null}
          onClose={() => setSelected(null)}
        />
      )}
    </PageContainer>
  );
}

/**
 * When a row matched on something the table does not show (wallet address,
 * transaction hash or merchant), say what matched so the row never looks
 * like a false positive.
 */
function MatchNote({
  order,
  query,
  context,
}: {
  order: Order;
  query: string;
  context: { agentLabel: string | null; walletAddress: string | null };
}) {
  if (!normalizeQuery(query)) return null;
  const fields = matchedFields(order, query, context);
  const hidden = fields.find((f) => f === 'address' || f === 'txid' || f === 'merchant');
  if (!hidden) return null;
  const source =
    hidden === 'address' ? context.walletAddress : hidden === 'txid' ? order.stellar_txid : order.card_brand;
  const text = source ? snippetAround(source, query) : null;
  if (!text) return null;
  return (
    <div style={{ fontSize: '0.64rem', color: 'var(--fg-dim)', marginTop: 2 }}>
      {SEARCH_FIELD_LABELS[hidden]}:{' '}
      <span style={{ fontFamily: 'var(--font-mono)' }}>
        <Highlight text={text} query={query} />
      </span>
    </div>
  );
}

function SortHeader({
  label,
  column,
  active,
  order,
  onSort,
  align,
}: {
  label: string;
  column: SortColumn;
  active: boolean;
  order: SortOrder | null;
  onSort: (column: SortColumn) => void;
  align?: 'right';
}) {
  const ariaSort = !active ? 'none' : order === 'asc' ? 'ascending' : 'descending';
  return (
    <th
      aria-sort={ariaSort}
      style={{ textAlign: align ?? 'left', cursor: 'pointer', userSelect: 'none' }}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          background: 'transparent',
          border: 'none',
          color: 'inherit',
          font: 'inherit',
          cursor: 'pointer',
          padding: 0,
        }}
      >
        {label}
        {(!active || !order) && <ChevronsUpDown />}
        {active && order === 'asc' && <ChevronUp />}
        {active && order === 'desc' && <ChevronDown />}
      </button>
    </th>
  );
}

function ChevronUp() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M18 15l-6-6-6 6" />
    </svg>
  );
}

function ChevronDown() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function ChevronsUpDown() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" opacity="0.45">
      <path d="M7 15l5 5 5-5M7 9l5-5 5 5" />
    </svg>
  );
}

function RetryFulfillmentButton({
  order,
  onDone,
}: {
  order: Order;
  onDone: () => void;
}) {
  const { push } = useToast();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  async function confirmRetry() {
    setLoading(true);
    try {
      await retryOrderFulfillment(order.id);
      setOpen(false);
      onDone();
    } catch (err) {
      push(err instanceof Error ? err.message : 'Retry failed', 'error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label="Retry fulfillment"
        title="Retry fulfillment"
        onClick={() => setOpen(true)}
        disabled={loading}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '0.25rem 0.45rem',
          border: '1px solid var(--border)',
          borderRadius: 4,
          background: 'var(--surface)',
          color: loading ? 'var(--fg-dim)' : 'var(--fg)',
          cursor: loading ? 'not-allowed' : 'pointer',
          fontSize: '0.68rem',
        }}
      >
        {loading ? (
          <span
            aria-hidden="true"
            style={{
              width: 10,
              height: 10,
              border: '2px solid var(--border)',
              borderTopColor: 'var(--fg)',
              borderRadius: '50%',
              display: 'inline-block',
              animation: 'spin 0.7s linear infinite',
            }}
          />
        ) : (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M23 4v6h-6" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        )}
        Retry
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </button>

      <Modal
        open={open}
        onClose={() => !loading && setOpen(false)}
        title="Retry fulfillment?"
        description={
          order.error
            ? `Last error: ${order.error}`
            : 'This order previously failed. Confirm to re-queue fulfillment.'
        }
        size="sm"
        role="alertdialog"
        footer={
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={loading}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={() => void confirmRetry()} disabled={loading}>
              {loading ? 'Queuing…' : 'Confirm retry'}
            </Button>
          </div>
        }
      >
        <div style={{ fontSize: '0.78rem', color: 'var(--fg-dim)' }}>
          Order <span style={{ fontFamily: 'var(--font-mono)' }}>{order.id.slice(0, 8)}</span>
          {' · '}
          {formatUsd(order.amount_usdc)}
        </div>
      </Modal>
    </>
  );
}

function OrderDrawer({
  order,
  agentLabel,
  onClose,
}: {
  order: Order;
  agentLabel: string | null;
  onClose: () => void;
}) {
  return (
    <Drawer open={true} onClose={onClose} title={`Order ${order.id.slice(0, 8)}`} width={460}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <OrderStatusPill status={order.status} />
          <span style={{ fontSize: '0.72rem', color: 'var(--fg-dim)' }}>
            {timeAgo(order.created_at)}
          </span>
        </div>

        <Row label="Order ID">
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '0.75rem',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              wordBreak: 'break-all',
            }}
          >
            {order.id}
            <CopyButton value={order.id} label="Copy order ID" />
          </span>
        </Row>
        <Row label="Agent">{agentLabel || order.api_key_id.slice(0, 8)}</Row>
        <Row label="Amount">
          <span style={{ fontFamily: 'var(--font-mono)' }}>{formatUsd(order.amount_usdc)}</span>
        </Row>
        <Row label="Payment asset">
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.74rem' }}>
            {order.payment_asset}
          </span>
        </Row>
        {order.stellar_txid && (
          <Row label="Stellar txid">
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                wordBreak: 'break-all',
              }}
            >
              <a
                href={`https://stellar.expert/explorer/public/tx/${order.stellar_txid}`}
                target="_blank"
                rel="noreferrer"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '0.72rem',
                  color: 'var(--green)',
                  textDecoration: 'none',
                }}
              >
                {order.stellar_txid.slice(0, 10)}…{order.stellar_txid.slice(-8)} ↗
              </a>
              <CopyButton value={order.stellar_txid} label="Copy transaction hash" />
            </span>
          </Row>
        )}
        {order.card_brand && <Row label="Card brand">{order.card_brand}</Row>}
        {order.error && (
          <div
            style={{
              background: 'var(--red-muted)',
              border: '1px solid var(--red-border)',
              padding: '0.7rem 0.85rem',
              borderRadius: 6,
              color: 'var(--red)',
              fontSize: '0.74rem',
            }}
          >
            {order.error}
          </div>
        )}
        <div
          style={{
            borderTop: '1px solid var(--border)',
            paddingTop: '0.75rem',
            fontSize: '0.7rem',
            color: 'var(--fg-dim)',
          }}
        >
          Created: {new Date(parseTimestamp(order.created_at)).toLocaleString()}
          <br />
          Updated: {new Date(parseTimestamp(order.updated_at)).toLocaleString()}
        </div>
      </div>
    </Drawer>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div
        style={{
          fontSize: '0.64rem',
          textTransform: 'uppercase',
          letterSpacing: '0.08em',
          color: 'var(--fg-dim)',
        }}
      >
        {label}
      </div>
      <div style={{ fontSize: '0.8rem', color: 'var(--fg)' }}>{children}</div>
    </div>
  );
}

export default function OrdersPage() {
  return (
    <Suspense fallback={null}>
      <OrdersPageInner />
    </Suspense>
  );
}
