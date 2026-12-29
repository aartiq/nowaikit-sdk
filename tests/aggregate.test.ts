import { describe, it, expect, vi, afterEach } from 'vitest';
import { ServiceNowClient, havingClause } from '../src/client.js';

function client() {
  return new ServiceNowClient({
    instanceUrl: 'https://example.service-now.com',
    authMethod: 'basic',
    basic: { username: 'u', password: 'p' },
  });
}

let lastUrl = '';
function mockFetch(body: unknown) {
  return vi.fn().mockImplementation((url: string) => {
    lastUrl = url;
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Map(),
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  });
}

describe('runAggregateQuery', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('uses sysparm_count for COUNT', async () => {
    globalThis.fetch = mockFetch({ result: [] }) as unknown as typeof fetch;
    await client().runAggregateQuery('incident', 'priority', 'COUNT');
    expect(lastUrl).toContain('sysparm_group_by=priority');
    expect(lastUrl).toContain('sysparm_count=true');
  });

  it('maps AVG/SUM to the matching stats fields', async () => {
    globalThis.fetch = mockFetch({ result: [] }) as unknown as typeof fetch;
    await client().runAggregateQuery('incident', 'category', 'AVG:reassignment_count,SUM:reopen_count');
    expect(lastUrl).toContain('sysparm_avg_fields=reassignment_count');
    expect(lastUrl).toContain('sysparm_sum_fields=reopen_count');
    expect(lastUrl).not.toContain('sysparm_count=true');
  });

  it('passes a having clause', async () => {
    globalThis.fetch = mockFetch({ result: [] }) as unknown as typeof fetch;
    await client().runAggregateQuery('incident', 'priority', 'COUNT', 'active=true', { having: 'COUNT>5' });
    // The four-part form ServiceNow accepts, URL-encoded.
    expect(lastUrl).toContain('sysparm_having=count%5Esys_id%5E%3E%5E5');
    expect(lastUrl).toContain('sysparm_query=active%3Dtrue');
  });

  it.each([
    ['COUNT>5', 'count^sys_id^>^5'],
    ['count >= 10', 'count^sys_id^>=^10'],
    ['AVG:reassignment_count>2.5', 'avg^reassignment_count^>^2.5'],
    ['SUM: business_duration != 0', 'sum^business_duration^!=^0'],
    ['count^priority^>^3', 'count^priority^>^3'],
  ])('writes having %j as %j', (given, sent) => {
    expect(havingClause(given)).toBe(sent);
  });

  it.each(['COUNT', 'AVG>5', 'more than 5', 'COUNT>5&sysparm_limit=1'])('refuses having %j before calling ServiceNow', async (bad) => {
    const fetchSpy = mockFetch({ result: [] });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await expect(client().runAggregateQuery('incident', 'priority', 'COUNT', undefined, { having: bad })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('getRecordCount', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('returns the numeric count from stats', async () => {
    globalThis.fetch = mockFetch({ result: { stats: { count: '42' } } }) as unknown as typeof fetch;
    const n = await client().getRecordCount('incident', 'active=true');
    expect(n).toBe(42);
    expect(lastUrl).toContain('sysparm_count=true');
    expect(lastUrl).toContain('sysparm_query=active%3Dtrue');
  });

  it('CMDB health counts the whole class and never a page of rows', async () => {
    const urls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      urls.push(url);
      const body = { result: { stats: { count: /ISNOTEMPTY/.test(url) ? '9000' : '12000' } } };
      return Promise.resolve({ ok: true, status: 200, statusText: 'OK', headers: new Map(), json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
    }) as unknown as typeof fetch;
    const h = await client().cmdbHealthDashboard();
    expect(h.server_metrics).toMatchObject({ total: 12000, with_ip: 9000, ip_completeness: '75.00' });
    expect(h.network_metrics.total).toBe(12000);
    expect(urls.every((u) => u.includes('/api/now/stats/'))).toBe(true);
  });
});
