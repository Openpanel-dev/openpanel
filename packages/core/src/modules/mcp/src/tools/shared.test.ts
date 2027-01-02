import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from 'bun:test';
import type { ServiceDeps } from '../../../../services';
import { resolveClientProjectId } from '../../../project/project.service';
import type { McpAuthContext } from '../auth';
import {
  localDays,
  MAX_RESPONSE_CHARS,
  resolveDateRange,
  table,
  toText,
  utcBounds,
} from './shared';

const noop = () => undefined;
/** Neither subject under test here touches a connection: `resolveClientProjectId`
 *  short-circuits before its one Postgres read for both cases below, and
 *  `toText` only logs when it cannot shrink. */
const deps = {
  logger: {
    fatal: noop,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    trace: noop,
    child: () => deps.logger,
  },
} as unknown as ServiceDeps;

const READ_CTX: McpAuthContext = {
  projectId: 'proj-abc',
  organizationId: 'org-1',
  clientType: 'read',
};

const ROOT_CTX: McpAuthContext = {
  projectId: null,
  organizationId: 'org-1',
  clientType: 'root',
};

describe('resolveDateRange', () => {
  beforeEach(() => {
    setSystemTime(new Date('2024-03-15T12:00:00.000Z'));
  });

  afterEach(() => {
    setSystemTime();
  });

  it('passes through explicit dates unchanged', () => {
    const result = resolveDateRange('2024-01-01', '2024-02-28');
    expect(result).toEqual({ startDate: '2024-01-01', endDate: '2024-02-28' });
  });

  it('defaults endDate to today when omitted', () => {
    const { endDate } = resolveDateRange('2024-01-01');
    expect(endDate).toBe('2024-03-15');
  });

  it('defaults startDate to 30 days ago when omitted', () => {
    const { startDate } = resolveDateRange(undefined, '2024-03-15');
    expect(startDate).toBe('2024-02-14');
  });

  it('defaults both to last 30 days when neither is provided', () => {
    const result = resolveDateRange();
    expect(result.endDate).toBe('2024-03-15');
    expect(result.startDate).toBe('2024-02-14');
  });
});

describe('dates in the organization timezone', () => {
  const depsIn = (timezone: string | null) =>
    ({
      ...deps,
      db: {
        project: {
          findUniqueOrThrow: async () => ({
            organization: { id: 'org-1', timezone },
          }),
        },
      },
    }) as unknown as ServiceDeps;

  // 00:30 on 30 March in Paris, the night after clocks went forward.
  beforeEach(() => {
    setSystemTime(new Date('2026-03-29T22:30:00.000Z'));
  });

  afterEach(() => {
    setSystemTime();
  });

  it('defaults to the last 30 local days', async () => {
    expect(await localDays(depsIn('Europe/Paris'), 'proj-abc')).toEqual({
      startDate: '2026-02-28',
      endDate: '2026-03-30',
    });
    expect(await localDays(depsIn(null), 'proj-abc')).toEqual({
      startDate: '2026-02-27',
      endDate: '2026-03-29',
    });
  });

  it.each([
    ['UTC', '2026-11-30', '2026-11-30 00:00:00', '2026-11-30 23:59:59'],
    [null, '2026-11-30', '2026-11-30 00:00:00', '2026-11-30 23:59:59'],
    [
      'Pacific/Honolulu',
      '2026-11-30',
      '2026-11-30 10:00:00',
      '2026-12-01 09:59:59',
    ],
    // 23 hours long, then 25.
    [
      'Europe/Paris',
      '2026-03-29',
      '2026-03-28 23:00:00',
      '2026-03-29 21:59:59',
    ],
    [
      'Europe/Paris',
      '2026-10-25',
      '2026-10-24 22:00:00',
      '2026-10-25 22:59:59',
    ],
  ])('%s: %s is one whole day in UTC', async (timezone, day, startDate, endDate) => {
    expect(await utcBounds(depsIn(timezone), 'proj-abc', day, day)).toEqual({
      startDate,
      endDate,
    });
  });

  it.each([
    '2026-07-01T12:00:00.000Z',
    '2026-12-15T12:00:00.000Z',
  ])('starts a day with two midnights at the first one, on %s', async (now) => {
    setSystemTime(new Date(now));
    expect(
      await utcBounds(
        depsIn('America/Havana'),
        'proj-abc',
        '2027-11-07',
        '2027-11-07'
      )
    ).toEqual({
      startDate: '2027-11-07 04:00:00',
      endDate: '2027-11-08 04:59:59',
    });
  });

  it('defaults UTC bounds to the last 30 local days', async () => {
    expect(await utcBounds(depsIn('Europe/Paris'), 'proj-abc')).toEqual({
      startDate: '2026-02-27 23:00:00',
      endDate: '2026-03-30 21:59:59',
    });
  });

  it('leaves a full timestamp as it is', async () => {
    const startDate = '2026-11-30T06:15:00-10:00';
    const endDate = '2026-12-01 03:00:00';
    expect(
      await utcBounds(
        depsIn('Pacific/Honolulu'),
        'proj-abc',
        startDate,
        endDate
      )
    ).toEqual({ startDate, endDate });
  });
});

describe('resolveClientProjectId', () => {
  it('returns the context projectId for read clients, ignoring any input', async () => {
    await expect(
      resolveClientProjectId(deps, {
        clientType: READ_CTX.clientType,
        clientProjectId: READ_CTX.projectId,
        organizationId: READ_CTX.organizationId,
        inputProjectId: undefined,
      })
    ).resolves.toBe('proj-abc');
    await expect(
      resolveClientProjectId(deps, {
        clientType: READ_CTX.clientType,
        clientProjectId: READ_CTX.projectId,
        organizationId: READ_CTX.organizationId,
        inputProjectId: 'other-proj',
      })
    ).resolves.toBe('proj-abc');
  });

  it('throws for root clients when no projectId is provided', async () => {
    await expect(
      resolveClientProjectId(deps, {
        clientType: ROOT_CTX.clientType,
        clientProjectId: ROOT_CTX.projectId,
        organizationId: ROOT_CTX.organizationId,
        inputProjectId: undefined,
      })
    ).rejects.toThrow('projectId is required');
  });
});

describe('table', () => {
  const rows = [
    { name: 'Google', sessions: 100, pageviews: 500, rate: 0.5 },
    { name: 'GitHub', sessions: 50, pageviews: 200, rate: 0.4 },
    { name: 'Reddit', sessions: 10, pageviews: 20, rate: 0.9 },
    { name: 'Hacker News', sessions: 1, pageviews: 2, rate: 0.1 },
  ];

  it('emits columns once and rows positionally', () => {
    const result = table(rows, { limit: 10 });
    expect(result.columns).toEqual(['name', 'sessions', 'pageviews', 'rate']);
    expect(result.rows[0]).toEqual(['Google', 100, 500, 0.5]);
    expect(result.total_rows).toBe(4);
    expect(result.note).toBeUndefined();
  });

  it('honours an explicit column order and drops unlisted fields', () => {
    const result = table(rows, { limit: 10, columns: ['sessions', 'name'] });
    expect(result.columns).toEqual(['sessions', 'name']);
    expect(result.rows[0]).toEqual([100, 'Google']);
  });

  it('rolls the tail into an (other) row that keeps totals reconcilable', () => {
    const result = table(rows, {
      limit: 2,
      sum: ['sessions', 'pageviews'],
      unit: 'sources',
    });
    // 2 kept rows + 1 rollup row
    expect(result.rows).toHaveLength(3);
    expect(result.total_rows).toBe(4);
    const other = result.rows[2] as unknown[];
    expect(other[0]).toBe('(other: 2 sources)');
    expect(other[1]).toBe(11); // 10 + 1 sessions
    expect(other[2]).toBe(22); // 20 + 2 pageviews
    // The head plus the rollup accounts for every session.
    const totalSessions = result.rows.reduce(
      (acc, row) => acc + (row[1] as number),
      0
    );
    expect(totalSessions).toBe(161);
  });

  it('leaves non-additive columns null on the rollup row rather than summing them', () => {
    const result = table(rows, { limit: 2, sum: ['sessions'] });
    const other = result.rows[2] as unknown[];
    // `rate` is an average — summing it would be a confident lie.
    expect(other[3]).toBeNull();
    expect(other[2]).toBeNull(); // pageviews not declared additive either
  });

  it('notes the omission when no additive columns are declared', () => {
    const result = table(rows, { limit: 2, unit: 'sources' });
    expect(result.rows).toHaveLength(2);
    expect(result.note).toContain('The remaining 2 were omitted');
  });

  it('warns that a SQL-capped result is not the full set', () => {
    const result = table(rows, {
      limit: 4,
      unit: 'pages',
      moreAvailable: true,
    });
    expect(result.rows).toHaveLength(4);
    expect(result.note).toContain('capped query');
  });

  it('handles an empty result without inventing columns', () => {
    const result = table([], { limit: 10 });
    expect(result.columns).toEqual([]);
    expect(result.rows).toEqual([]);
    expect(result.total_rows).toBe(0);
  });
});

describe('toText', () => {
  const parse = (data: unknown) =>
    JSON.parse(toText(deps, data).content[0].text) as Record<string, unknown>;

  it('serializes compactly — no indentation', () => {
    const { text } = toText(deps, { a: 1, b: [1, 2] }).content[0];
    expect(text).toBe('{"a":1,"b":[1,2]}');
  });

  it('shrinks an oversized table instead of returning it whole', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      name: `source-number-${i}-with-a-fairly-long-label`,
      sessions: i,
    }));
    const oversized = table(rows, { limit: 5000 });
    const { text } = toText(deps, oversized).content[0];
    expect(text.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const parsed = JSON.parse(text) as { rows: unknown[]; note: string };
    expect(parsed.rows.length).toBeLessThan(5000);
    expect(parsed.note).toContain('fit the response size limit');
  });

  it('shrinks a table nested inside a wrapper object', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      path: `/some/quite/long/path/segment/${i}`,
      sessions: i,
    }));
    const parsed = parse({
      summary: { total: 5000 },
      pages: table(rows, { limit: 5000 }),
    }) as { summary: unknown; pages: { rows: unknown[] } };
    expect(parsed.summary).toEqual({ total: 5000 });
    expect(parsed.pages.rows.length).toBeLessThan(5000);
  });

  it('degrades to a explanatory error when nothing is shrinkable', () => {
    const parsed = parse({ blob: 'x'.repeat(MAX_RESPONSE_CHARS + 1) });
    expect(parsed.error).toBe('response_too_large');
    expect(parsed.message).toContain('Narrow the request');
  });
});
