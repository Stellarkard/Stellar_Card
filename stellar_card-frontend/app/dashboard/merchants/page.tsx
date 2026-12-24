// Merchants — the enabled gift-card catalogue.

'use client';

import { useEffect, useMemo, useState } from 'react';
import { Card } from '../_ui/Card';
import { Pill } from '../_ui/Pill';
import { PageContainer } from '../_ui/PageContainer';
import { PageHeader } from '../_ui/PageHeader';
import { EmptyState } from '../_ui/EmptyState';
import { fetchMerchants } from '../_lib/api';
import type { EnabledMerchant } from '../_lib/types';
import { formatUsd } from '../_lib/format';
import { Input } from '../_ui/Input';
import { Button } from '../_ui/Button';
import { Drawer } from '../_ui/Drawer';

const FALLBACK_CATEGORY = 'Other';

export default function MerchantsPage() {
  const [merchants, setMerchants] = useState<EnabledMerchant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeCategory, setActiveCategory] = useState('All');

  useEffect(() => {
    let alive = true;
    fetchMerchants()
      .then((d) => {
        if (alive) setMerchants(d.merchants);
      })
      .catch((err) => {
        if (alive) setError((err as Error).message || 'Could not load merchants.');
      });
    return () => {
      alive = false;
    };
  }, []);

  const categories = useMemo(() => {
    if (!merchants) return ['All'];
    return ['All', ...Array.from(new Set(merchants.map((m) => m.category?.trim() || FALLBACK_CATEGORY))).sort()];
  }, [merchants]);

  const visibleMerchants = useMemo(
    () =>
      merchants?.filter(
        (m) => activeCategory === 'All' || (m.category?.trim() || FALLBACK_CATEGORY) === activeCategory,
      ) ?? [],
    [activeCategory, merchants],
  );

  return (
    <PageContainer>
      <PageHeader
        title="Merchants"
        subtitle="Gift card products Stellar_Card has onboarded. More are coming — contact support if you need a specific one enabled."
      />
      <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', marginBottom: '1rem' }}>
        <div style={{ flex: 1, maxWidth: 420 }}>
          <Input aria-label="Search merchants" placeholder="Search merchants…" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <Button onClick={() => setRequestOpen(true)}>Request new merchant</Button>
      </div>

      {error ? (
        <Card>
          <EmptyState title="Couldn't load merchants" description={error} />
        </Card>
      ) : merchants === null ? (
        <Card>
          <EmptyState title="Loading…" description="Fetching the enabled merchant catalog." />
        </Card>
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Merchant categories"
            style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginBottom: '1rem' }}
          >
            {categories.map((category) => (
              <button
                key={category}
                type="button"
                role="tab"
                aria-selected={activeCategory === category}
                onClick={() => setActiveCategory(category)}
                style={{
                  border: `1px solid ${activeCategory === category ? 'var(--fg)' : 'var(--border)'}`,
                  borderRadius: 999,
                  padding: '0.4rem 0.8rem',
                  background: activeCategory === category ? 'var(--surface-2)' : 'transparent',
                  color: activeCategory === category ? 'var(--fg)' : 'var(--fg-muted)',
                  cursor: 'pointer',
                  fontSize: '0.74rem',
                  fontWeight: activeCategory === category ? 600 : 500,
                }}
              >
                {category}
              </button>
            ))}
          </div>

          {visibleMerchants.length === 0 ? (
            <Card>
              <EmptyState title="No merchants in this category" description="Try another category." />
            </Card>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
                gap: '1rem',
              }}
            >
              {visibleMerchants.map((m) => (
                <MerchantCard key={m.id} merchant={m} />
              ))}
              {activeCategory === 'All' && <ComingSoonCard />}
            </div>
          )}
        </>
      )}
      <MerchantDetails merchant={selected} onClose={() => setSelected(null)} />
      <RequestMerchantDialog open={requestOpen} onClose={() => setRequestOpen(false)} />
    </PageContainer>
  );
}

function MerchantCard({ merchant }: { merchant: EnabledMerchant }) {
  const category = merchant.category?.trim() || FALLBACK_CATEGORY;
  return (
    <Card padding="1.25rem">
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
        <MerchantLogo merchant={merchant} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--fg)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {merchant.name}
          </div>
          <div style={{ fontSize: '0.7rem', color: 'var(--fg-dim)' }}>
            {category} · {merchant.country} · {merchant.currency}
          </div>
        </div>
        <Pill tone="green">Enabled</Pill>
      </div>
      <div style={{ fontSize: '0.76rem', color: 'var(--fg-dim)', lineHeight: 1.5, minHeight: 44, marginTop: '0.8rem' }}>
        {merchant.description}
      </div>
      <div style={{ paddingTop: '0.5rem', borderTop: '1px solid var(--border)', marginTop: '0.8rem' }}>
        <div style={{ fontSize: '0.62rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--fg-dim)', marginBottom: 2 }}>
          Purchase range
        </div>
        <div style={{ fontSize: '0.82rem', fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--fg)' }}>
          {formatUsd(merchant.min_amount, 0)}–{formatUsd(merchant.max_amount, 0)}
        </div>
      </div>
    </Card>
  );
}

function MerchantLogo({ merchant }: { merchant: EnabledMerchant }) {
  const [failed, setFailed] = useState(false);
  const initials = merchant.name.split(/\W+/).filter(Boolean).map((word) => word[0]).slice(0, 2).join('').toUpperCase() || '?';

  if (failed || !merchant.logo_url) {
    return (
      <div aria-label={`${merchant.name} logo fallback`} role="img" style={{ width: 42, height: 42, flexShrink: 0, borderRadius: 8, background: 'var(--surface-2)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '0.85rem', color: 'var(--fg)', border: '1px solid var(--border)' }}>
        {initials}
      </div>
    );
  }

  return (
    <img
      src={merchant.logo_url}
      alt={`${merchant.name} logo`}
      width={42}
      height={42}
      loading="lazy"
      onError={() => setFailed(true)}
      style={{ width: 42, height: 42, flexShrink: 0, objectFit: 'contain', borderRadius: 8, padding: 5, background: 'var(--surface-2)', border: '1px solid var(--border)' }}
    />
  );
}

function ComingSoonCard() {
  return (
    <div style={{ background: 'transparent', border: '1px dashed var(--border-strong)', borderRadius: 12, padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.55rem', justifyContent: 'center', alignItems: 'center', textAlign: 'center', color: 'var(--fg-dim)', minHeight: 220 }}>
      <div style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--fg-muted)' }}>More merchants coming</div>
      <div style={{ fontSize: '0.72rem', maxWidth: 220, lineHeight: 1.5 }}>
        We&apos;re evaluating which merchants to onboard next. If you need a specific one, send feedback — we prioritise based on demand.
      </div>
    </div>
  );
}
