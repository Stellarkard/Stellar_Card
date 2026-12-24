import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  EXPORT_COLUMNS,
  buildExport,
  downloadExport,
  exportFilename,
  neutralizeFormula,
  ordersToCsv,
  ordersToJson,
  sanitizeCsvField,
  toExportRow,
} from './export';
import type { Order } from '../_lib/types';

const order = (overrides: Partial<Order> = {}): Order => ({
  id: 'ord-1',
  status: 'delivered',
  amount_usdc: '25.50',
  payment_asset: 'USDC',
  error: null,
  created_at: '2026-03-04 05:06:07',
  updated_at: '2026-03-04 05:06:07',
  stellar_txid: 'abcdef0123456789',
  card_brand: 'USD Visa Card',
  api_key_id: 'key-1',
  api_key_label: 'Shopping Agent',
  ...overrides,
});

describe('neutralizeFormula', () => {
  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '=cmd|" /C calc"!A0', '\tcmd', '\rcmd'])(
    'prefixes a quote to %j',
    (value) => {
      expect(neutralizeFormula(value)).toBe(`'${value}`);
    },
  );

  it.each(['  =1+1', ' +1', '\t=1', '  @x'])(
    'catches a formula hidden behind leading whitespace: %j',
    (value) => {
      expect(neutralizeFormula(value)).toBe(`'${value}`);
    },
  );

  it.each(['Visa', '10.50', 'a=b', 'x+y', 'name@example.com', "'already", '', 'A-1'])(
    'leaves %j alone',
    (value) => {
      expect(neutralizeFormula(value)).toBe(value);
    },
  );
});

describe('sanitizeCsvField', () => {
  it('passes plain text through', () => {
    expect(sanitizeCsvField('Shopping Agent')).toBe('Shopping Agent');
  });

  it('turns null and undefined into an empty field', () => {
    expect(sanitizeCsvField(null)).toBe('');
    expect(sanitizeCsvField(undefined)).toBe('');
  });

  it('stringifies numbers', () => {
    expect(sanitizeCsvField(12.5)).toBe('12.5');
  });

  it('quotes a field with a comma, quote or line break', () => {
    expect(sanitizeCsvField('a,b')).toBe('"a,b"');
    expect(sanitizeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(sanitizeCsvField('line1\nline2')).toBe('"line1\nline2"');
    expect(sanitizeCsvField('line1\r\nline2')).toBe('"line1\r\nline2"');
  });

  it('neutralizes a formula before quoting', () => {
    expect(sanitizeCsvField('=1+1')).toBe("'=1+1");
    expect(sanitizeCsvField('=HYPERLINK("http://evil","x")')).toBe(
      `"'=HYPERLINK(""http://evil"",""x"")"`,
    );
  });

  it('keeps a legitimate comma-bearing formula-like value quoted and neutralized', () => {
    expect(sanitizeCsvField('-5, urgent')).toBe(`"'-5, urgent"`);
  });
});

describe('toExportRow', () => {
  it('maps an order to the exported columns', () => {
    expect(toExportRow(order())).toEqual({
      id: 'ord-1',
      timestamp: '2026-03-04T05:06:07.000Z',
      amount_usdc: '25.50',
      status: 'delivered',
      merchant: 'USD Visa Card',
      agent: 'Shopping Agent',
      payment_asset: 'USDC',
      stellar_txid: 'abcdef0123456789',
    });
  });

  it('reads both SQLite and ISO timestamps as UTC', () => {
    expect(toExportRow(order({ created_at: '2026-03-04T05:06:07Z' })).timestamp).toBe(
      '2026-03-04T05:06:07.000Z',
    );
  });

  it('exports an unreadable timestamp as it came, not "Invalid Date"', () => {
    expect(toExportRow(order({ created_at: 'not a date' })).timestamp).toBe('not a date');
  });

  it('falls back to the key id when the agent has no name, and blanks missing fields', () => {
    const row = toExportRow(order({ api_key_label: null, card_brand: null, stellar_txid: null }));
    expect(row.agent).toBe('key-1');
    expect(row.merchant).toBe('');
    expect(row.stellar_txid).toBe('');
  });
});

describe('ordersToCsv', () => {
  it('has a header row with the documented columns, in order', () => {
    const header = ordersToCsv([]).split('\r\n')[0] ?? '';
    expect(header).toBe(
      'Order ID,Timestamp,Amount (USDC),Status,Merchant,Agent,Payment asset,Stellar txid',
    );
    expect(EXPORT_COLUMNS.map((c) => c.header)).toEqual(header.split(','));
  });

  it('exports an empty list as just the header', () => {
    expect(ordersToCsv([])).toBe(
      'Order ID,Timestamp,Amount (USDC),Status,Merchant,Agent,Payment asset,Stellar txid\r\n',
    );
  });

  it('writes one CRLF-terminated line per order', () => {
    const csv = ordersToCsv([order(), order({ id: 'ord-2', status: 'failed' })]);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(4); // header, 2 rows, trailing empty after the last CRLF
    expect(lines[1]).toBe(
      'ord-1,2026-03-04T05:06:07.000Z,25.50,delivered,USD Visa Card,Shopping Agent,USDC,abcdef0123456789',
    );
    expect(lines[2]?.startsWith('ord-2,')).toBe(true);
    expect(lines[3]).toBe('');
  });

  it('neutralizes formula injection from an attacker-controlled agent name', () => {
    const csv = ordersToCsv([
      order({ api_key_label: '=HYPERLINK("http://evil.example","click")' }),
    ]);
    const row = csv.split('\r\n')[1];
    expect(row).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`);
    expect(row).not.toMatch(/,=HYPERLINK/);
  });

  it.each(['=1+1', '+1+1', '-1+1', '@SUM(1)', '\t=1'])(
    'neutralizes %j in every text column',
    (payload) => {
      const csv = ordersToCsv([
        order({
          id: payload,
          status: payload,
          card_brand: payload,
          api_key_label: payload,
          stellar_txid: payload,
        }),
      ]);
      const rowFields = csv.split('\r\n')[1] ?? '';
      // No field may begin with a formula character.
      for (const field of rowFields.split(',')) {
        expect(field.replace(/^"/, '')).not.toMatch(/^[=+\-@\t]/);
      }
    },
  );

  it('keeps commas, quotes and newlines inside a quoted field without breaking rows', () => {
    const csv = ordersToCsv([order({ api_key_label: 'Acme, "Inc"\nTeam' })]);
    expect(csv).toContain('"Acme, ""Inc""\nTeam"');
    // Parsing by RFC 4180 rules yields exactly header + one row.
    const records = parseCsv(csv);
    expect(records).toHaveLength(2);
    expect(records[1]?.[5]).toBe('Acme, "Inc"\nTeam');
  });

  it('round-trips ordinary data through a CSV parser', () => {
    const records = parseCsv(
      ordersToCsv([order(), order({ id: 'ord-2', api_key_label: 'Bob, the agent' })]),
    );
    expect(records[0]).toEqual(EXPORT_COLUMNS.map((c) => c.header));
    expect(records[1]?.[0]).toBe('ord-1');
    expect(records[2]?.[5]).toBe('Bob, the agent');
  });
});

/** Minimal RFC 4180 parser, enough to check quoting round-trips. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe('ordersToJson', () => {
  const now = new Date('2026-03-05T10:00:00Z');

  it('is pretty-printed JSON with an envelope', () => {
    const json = ordersToJson([order()], now);
    expect(json).toContain('\n  "exported_at"');
    const parsed = JSON.parse(json);
    expect(parsed.exported_at).toBe('2026-03-05T10:00:00.000Z');
    expect(parsed.count).toBe(1);
    expect(parsed.orders[0]).toEqual(toExportRow(order()));
  });

  it('exports an empty list', () => {
    expect(JSON.parse(ordersToJson([], now))).toEqual({
      exported_at: '2026-03-05T10:00:00.000Z',
      count: 0,
      orders: [],
    });
  });

  it('does not alter values (JSON is not formula-executed)', () => {
    const parsed = JSON.parse(ordersToJson([order({ api_key_label: '=1+1' })], now));
    expect(parsed.orders[0].agent).toBe('=1+1');
  });
});

describe('exportFilename', () => {
  it('uses orders-export-YYYY-MM-DD with the right extension, zero padded', () => {
    expect(exportFilename('csv', new Date(2026, 0, 5))).toBe('orders-export-2026-01-05.csv');
    expect(exportFilename('json', new Date(2026, 11, 31))).toBe('orders-export-2026-12-31.json');
  });
});

describe('buildExport', () => {
  const now = new Date(2026, 2, 5, 10, 0, 0);

  it('builds a CSV with its filename, mime type and count', () => {
    const built = buildExport([order(), order({ id: 'ord-2' })], 'csv', now);
    expect(built.filename).toBe('orders-export-2026-03-05.csv');
    expect(built.mimeType).toBe('text/csv;charset=utf-8');
    expect(built.count).toBe(2);
    expect(built.content).toBe(ordersToCsv([order(), order({ id: 'ord-2' })]));
  });

  it('builds a JSON export', () => {
    const built = buildExport([order()], 'json', now);
    expect(built.filename).toBe('orders-export-2026-03-05.json');
    expect(built.mimeType).toBe('application/json;charset=utf-8');
    expect(JSON.parse(built.content).count).toBe(1);
  });
});

describe('downloadExport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function stubBrowser() {
    const anchor = {
      href: '',
      download: '',
      style: { display: '' },
      click: vi.fn(),
    } as unknown as HTMLAnchorElement & {
      click: ReturnType<typeof vi.fn>;
    };
    const body = { appendChild: vi.fn(), removeChild: vi.fn() };
    vi.stubGlobal('document', { createElement: vi.fn(() => anchor), body });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    return { anchor, body, create, revoke };
  }

  it('clicks a download link with the right filename, then cleans up', () => {
    vi.useFakeTimers();
    const { anchor, body, create, revoke } = stubBrowser();
    downloadExport(buildExport([order()], 'csv', new Date(2026, 2, 5)));
    expect(anchor.download).toBe('orders-export-2026-03-05.csv');
    expect(anchor.href).toBe('blob:test');
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(body.appendChild).toHaveBeenCalledWith(anchor);
    expect(body.removeChild).toHaveBeenCalledWith(anchor);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:test');
  });

  it('adds a UTF-8 byte order mark to CSV so Excel reads accents', async () => {
    const { create } = stubBrowser();
    downloadExport(buildExport([order({ api_key_label: 'Café' })], 'csv'));
    const blob = create.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('text/csv;charset=utf-8');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(await blob.text()).toContain('Café');
  });

  it('does not add a byte order mark to JSON', async () => {
    const { create } = stubBrowser();
    downloadExport(buildExport([order()], 'json'));
    const blob = create.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('application/json;charset=utf-8');
    expect((await blob.text()).startsWith('{')).toBe(true);
  });
});
