import { describe, it, expect } from 'vitest';
import {
  MAX_QUERY_LENGTH,
  matchedFields,
  normalizeQuery,
  orderMatchesQuery,
  snippetAround,
  splitMatches,
} from './search';
import type { Order } from '../_lib/types';

const order = (overrides: Partial<Order> = {}): Order => ({
  id: 'a1b2c3d4-0000-4000-8000-000000000001',
  status: 'delivered',
  amount_usdc: '25.00',
  payment_asset: 'USDC',
  error: null,
  created_at: '2026-01-02T03:04:05Z',
  updated_at: '2026-01-02T03:04:05Z',
  stellar_txid: '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0',
  card_brand: 'USD Visa Card',
  api_key_id: 'key-1',
  api_key_label: 'Shopping Agent',
  ...overrides,
});

const ADDRESS = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const ctx = { walletAddress: ADDRESS };

describe('normalizeQuery', () => {
  it('trims and lower-cases', () => {
    expect(normalizeQuery('  AbC ')).toBe('abc');
  });
  it('is empty for blank input', () => {
    expect(normalizeQuery('')).toBe('');
    expect(normalizeQuery('   \t ')).toBe('');
  });
  it('caps the length', () => {
    expect(normalizeQuery('x'.repeat(MAX_QUERY_LENGTH + 50))).toHaveLength(MAX_QUERY_LENGTH);
  });
});

describe('orderMatchesQuery', () => {
  it('matches everything for an empty or blank query', () => {
    expect(orderMatchesQuery(order(), '')).toBe(true);
    expect(orderMatchesQuery(order(), '   ')).toBe(true);
  });

  it('matches by order ID, in full or in part, any case', () => {
    expect(orderMatchesQuery(order(), 'a1b2c3d4')).toBe(true);
    expect(orderMatchesQuery(order(), 'A1B2C3D4')).toBe(true);
    expect(orderMatchesQuery(order(), '8000-0000000000')).toBe(true);
  });

  it('matches by agent name', () => {
    expect(orderMatchesQuery(order(), 'shopping')).toBe(true);
  });

  it('falls back to the agent list name when the order has no label', () => {
    expect(
      orderMatchesQuery(order({ api_key_label: null }), 'research', { agentLabel: 'Research Bot' }),
    ).toBe(true);
    expect(orderMatchesQuery(order({ api_key_label: null }), 'research')).toBe(false);
  });

  it('matches by Stellar wallet address', () => {
    expect(orderMatchesQuery(order(), ADDRESS.slice(0, 10), ctx)).toBe(true);
    expect(orderMatchesQuery(order(), ADDRESS.slice(0, 10).toLowerCase(), ctx)).toBe(true);
    expect(orderMatchesQuery(order(), ADDRESS.slice(0, 10))).toBe(false); // no wallet known
  });

  it('matches by Stellar transaction hash', () => {
    expect(orderMatchesQuery(order(), '9f8e7d6c')).toBe(true);
  });

  it('matches by merchant (the card brand)', () => {
    expect(orderMatchesQuery(order(), 'visa')).toBe(true);
    expect(orderMatchesQuery(order({ card_brand: null }), 'visa')).toBe(false);
  });

  it('does not match unrelated text', () => {
    expect(orderMatchesQuery(order(), 'zzzz-nope', ctx)).toBe(false);
  });

  it('trims the query before matching', () => {
    expect(orderMatchesQuery(order(), '  shopping  ')).toBe(true);
  });

  it('handles an order with every searchable field missing', () => {
    const bare = order({ stellar_txid: null, card_brand: null, api_key_label: null });
    expect(orderMatchesQuery(bare, 'a1b2')).toBe(true);
    expect(orderMatchesQuery(bare, 'anything-else')).toBe(false);
  });

  it('treats regex characters as plain text', () => {
    expect(orderMatchesQuery(order(), '.*')).toBe(false);
    expect(orderMatchesQuery(order({ api_key_label: 'Agent (beta)' }), '(beta)')).toBe(true);
    expect(orderMatchesQuery(order({ api_key_label: 'a.b' }), 'a.b')).toBe(true);
    expect(orderMatchesQuery(order({ api_key_label: 'axb' }), 'a.b')).toBe(false);
  });
});

describe('matchedFields', () => {
  it('lists every field that matched', () => {
    expect(matchedFields(order(), 'a', ctx).sort()).toEqual(
      ['address', 'agent', 'id', 'merchant', 'txid'].sort(),
    );
  });
  it('lists only the matching field', () => {
    expect(matchedFields(order(), 'shopping')).toEqual(['agent']);
    expect(matchedFields(order(), 'visa')).toEqual(['merchant']);
    expect(matchedFields(order(), ADDRESS.slice(0, 8), ctx)).toEqual(['address']);
  });
  it('is empty for an empty query or no match', () => {
    expect(matchedFields(order(), '')).toEqual([]);
    expect(matchedFields(order(), 'zzzz')).toEqual([]);
  });
});

describe('splitMatches', () => {
  it('returns one plain segment for an empty query or empty text', () => {
    expect(splitMatches('hello', '')).toEqual([{ text: 'hello', match: false }]);
    expect(splitMatches('', 'x')).toEqual([{ text: '', match: false }]);
  });

  it('returns one plain segment when nothing matches', () => {
    expect(splitMatches('hello', 'z')).toEqual([{ text: 'hello', match: false }]);
  });

  it('marks a match in the middle and keeps the original casing', () => {
    expect(splitMatches('Shopping Agent', 'ping')).toEqual([
      { text: 'Shop', match: false },
      { text: 'ping', match: true },
      { text: ' Agent', match: false },
    ]);
  });

  it('is case insensitive in both directions', () => {
    expect(splitMatches('ABC', 'b')).toEqual([
      { text: 'A', match: false },
      { text: 'B', match: true },
      { text: 'C', match: false },
    ]);
  });

  it('marks every occurrence', () => {
    expect(splitMatches('abcabc', 'bc')).toEqual([
      { text: 'a', match: false },
      { text: 'bc', match: true },
      { text: 'a', match: false },
      { text: 'bc', match: true },
    ]);
  });

  it('handles a match at the start, at the end, and the whole string', () => {
    expect(splitMatches('abc', 'a')).toEqual([
      { text: 'a', match: true },
      { text: 'bc', match: false },
    ]);
    expect(splitMatches('abc', 'c')).toEqual([
      { text: 'ab', match: false },
      { text: 'c', match: true },
    ]);
    expect(splitMatches('abc', 'ABC')).toEqual([{ text: 'abc', match: true }]);
  });

  it('does not overlap matches', () => {
    expect(splitMatches('aaaa', 'aa')).toEqual([
      { text: 'aa', match: true },
      { text: 'aa', match: true },
    ]);
  });

  it('highlights regex characters literally', () => {
    expect(splitMatches('a.b a-b', '.')).toEqual([
      { text: 'a', match: false },
      { text: '.', match: true },
      { text: 'b a-b', match: false },
    ]);
  });

  it('puts every character back together', () => {
    const text = 'Order #12 (Visa) — a.b';
    for (const q of ['order', '(visa)', '—', 'a.b', '#1']) {
      expect(
        splitMatches(text, q)
          .map((s) => s.text)
          .join(''),
      ).toBe(text);
    }
  });

  it('does not highlight when lower-casing changes the string length', () => {
    // 'İ' lower-cases to two code units, which would shift every index.
    expect(splitMatches('İstanbul', 'stan')).toEqual([{ text: 'İstanbul', match: false }]);
  });

  it('returns markup characters as plain text for the caller to escape', () => {
    expect(splitMatches('<b>x</b>', 'x')).toEqual([
      { text: '<b>', match: false },
      { text: 'x', match: true },
      { text: '</b>', match: false },
    ]);
  });
});

describe('snippetAround', () => {
  const hash = '0123456789abcdef0123456789abcdef';

  it('returns null for no query, no text or no match', () => {
    expect(snippetAround(hash, '')).toBeNull();
    expect(snippetAround('', 'a')).toBeNull();
    expect(snippetAround(hash, 'zzz')).toBeNull();
  });

  it('adds ellipses on the sides that were cut', () => {
    expect(snippetAround(hash, 'abcdef0123', 4)).toBe('…6789abcdef01234567…');
  });

  it('has no leading ellipsis at the start and no trailing one at the end', () => {
    expect(snippetAround(hash, '0123', 3)).toBe('0123456…');
    expect(snippetAround('xyzabc', 'abc', 2)).toBe('…yzabc');
  });

  it('returns the whole text when it is short', () => {
    expect(snippetAround('abc', 'b', 6)).toBe('abc');
  });
});
