import { describe, it, expect, vi, afterEach } from 'vitest';
import { client, ok, mockFetch } from './fixtures.js';

const SYS = 'a'.repeat(32);

/** A fetch that never answers until the SDK's own timeout aborts it, like a slow business rule. */
function hangingFetch(): { calls: { method: string }[] } {
  const calls: { method: string }[] = [];
  globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit = {}) => {
    calls.push({ method: String(init.method || 'GET') });
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  }) as unknown as typeof fetch;
  return { calls };
}

function status(code: number, headers: Record<string, string> = {}) {
  return ok({ error: { message: `HTTP ${code}` } }, headers, code);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('writes are never replayed', () => {
  it('a timed-out create sends exactly one POST and reports WRITE_UNCONFIRMED', async () => {
    const { calls } = hangingFetch();
    const sn = client({ maxRetries: 3, retryDelayMs: 1, requestTimeoutMs: 20 });
    await expect(sn.createRecord('incident', { short_description: 'x' })).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('a timed-out update and delete are sent once each', async () => {
    let h = hangingFetch();
    const sn = client({ maxRetries: 3, retryDelayMs: 1, requestTimeoutMs: 20 });
    await expect(sn.updateRecord('incident', SYS, { state: '2' })).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' });
    expect(h.calls).toHaveLength(1);
    h = hangingFetch();
    await expect(sn.deleteRecord('incident', SYS)).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' });
    expect(h.calls).toHaveLength(1);
  });

  it('a network error on a create sends one POST', async () => {
    let n = 0;
    globalThis.fetch = vi.fn().mockImplementation(() => { n++; return Promise.reject(new TypeError('fetch failed')); }) as unknown as typeof fetch;
    await expect(client({ maxRetries: 3, retryDelayMs: 1 }).createRecord('incident', {})).rejects.toThrow();
    expect(n).toBe(1);
  });

  it('a 500 on a create sends one POST', async () => {
    const calls = mockFetch(() => status(500));
    await expect(client({ maxRetries: 3, retryDelayMs: 1 }).createRecord('incident', {})).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('a 403 on an update sends one PATCH', async () => {
    const calls = mockFetch(() => status(403));
    await expect(client({ maxRetries: 3, retryDelayMs: 1 }).updateRecord('incident', SYS, {})).rejects.toMatchObject({ code: 'INSUFFICIENT_PRIVILEGES' });
    expect(calls).toHaveLength(1);
  });
});

describe('what is still retried', () => {
  it('a create is sent again after 429 and after 503, then succeeds', async () => {
    for (const code of [429, 503]) {
      let n = 0;
      const calls = mockFetch(() => (++n === 1 ? status(code, { 'Retry-After': '0' }) : ok({ result: { sys_id: SYS } })));
      const rec = await client({ maxRetries: 2, retryDelayMs: 1 }).createRecord('incident', {});
      expect(rec.sys_id).toBe(SYS);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST']);
    }
  });

  it('waits for Retry-After before sending again', async () => {
    let n = 0;
    mockFetch(() => (++n === 1 ? status(503, { 'Retry-After': '2' }) : ok({ result: { sys_id: SYS } })));
    const delays: number[] = [];
    const sn = client({ maxRetries: 1, retryDelayMs: 1, hooks: { onRetry: (c: { delayMs: number }) => { delays.push(c.delayMs); } } });
    vi.useFakeTimers();
    try {
      const pending = sn.createRecord('incident', {});
      await vi.advanceTimersByTimeAsync(2000);
      await pending;
    } finally { vi.useRealTimers(); }
    expect(delays).toEqual([2000]);
  });

  it('a timed-out read is retried', async () => {
    const { calls } = hangingFetch();
    const sn = client({ maxRetries: 2, retryDelayMs: 1, requestTimeoutMs: 20 });
    await expect(sn.getRecord('incident', SYS)).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it('a read is retried on 500', async () => {
    let n = 0;
    const calls = mockFetch(() => (++n < 3 ? status(500) : ok({ result: [] })));
    await client({ maxRetries: 3, retryDelayMs: 1 }).queryRecords({ table: 'incident' });
    expect(calls).toHaveLength(3);
  });
});
