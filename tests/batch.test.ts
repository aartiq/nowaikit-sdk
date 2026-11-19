import { describe, it, expect, afterEach } from 'vitest';
import { buildBatchPayload, parseBatchResponse } from '../src/batch.js';
import { client, ok, mockFetch } from './fixtures.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('buildBatchPayload', () => {
  it('sets batch_request_id, header arrays and Base64 bodies', () => {
    const p = buildBatchPayload([
      { id: 'a', method: 'GET', url: '/api/now/table/incident?sysparm_limit=1' },
      { id: 'b', method: 'POST', url: 'api/now/table/incident', body: { short_description: 'Héllo' }, headers: { 'X-Test': '1' } },
    ], 'batch1');
    expect(p.batch_request_id).toBe('batch1');
    expect(p.rest_requests[0].headers).toEqual([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Accept', value: 'application/json' },
    ]);
    expect(p.rest_requests[0].body).toBeUndefined();
    expect(p.rest_requests[1].url).toBe('/api/now/table/incident');
    expect(p.rest_requests[1].headers[0]).toEqual({ name: 'X-Test', value: '1' });
    expect(JSON.parse(unb64(p.rest_requests[1].body!))).toEqual({ short_description: 'Héllo' });
  });

  it('accepts string bodies, header arrays and full instance URLs', () => {
    const p = buildBatchPayload([{
      method: 'PATCH',
      url: 'https://acme.service-now.com/api/now/table/incident/abc',
      body: '{"state":"2"}',
      headers: [{ name: 'Accept', value: 'application/xml' }],
    }]);
    const r = p.rest_requests[0];
    expect(r.url).toBe('/api/now/table/incident/abc');
    expect(unb64(r.body!)).toBe('{"state":"2"}');
    expect(r.headers).toEqual([{ name: 'Accept', value: 'application/xml' }, { name: 'Content-Type', value: 'application/json' }]);
    expect(r.id).toMatch(/^batch_\d+_0$/);
  });

  it('rejects empty and oversized batches', () => {
    expect(() => buildBatchPayload([])).toThrow(/at least one/);
    expect(() => buildBatchPayload(Array.from({ length: 51 }, () => ({ method: 'GET' as const, url: '/x' })))).toThrow(/50/);
  });
});

describe('parseBatchResponse', () => {
  it('decodes Base64 bodies and header arrays', () => {
    const items = parseBatchResponse({
      batch_request_id: 'x',
      serviced_requests: [
        { id: 'a', status_code: 200, status_text: 'OK', body: b64('{"result":[{"sys_id":"1"}]}'), body_encoding: 'base64', headers: [{ name: 'X-Total-Count', value: '705' }] },
        { id: 'b', status_code: 404, status_text: 'Not Found', body: b64('{"error":{"message":"No Record found"},"status":"failure"}'), body_encoding: 'base64' },
      ],
      unserviced_requests: ['c'],
    });
    expect(items[0]).toMatchObject({ id: 'a', status_code: 200, body: { result: [{ sys_id: '1' }] }, headers: { 'X-Total-Count': '705' } });
    expect(items[0].error).toBeUndefined();
    expect(items[1]).toMatchObject({ id: 'b', status_code: 404, error: 'No Record found' });
    expect(items[2]).toMatchObject({ id: 'c', status_code: 0 });
  });

  it('decodes Base64 JSON when body_encoding is missing, and keeps plain JSON working', () => {
    const items = parseBatchResponse({ serviced_requests: [
      { id: 'a', status_code: 200, body: b64('{"result":{"n":1}}') },
      { id: 'b', status_code: 200, body: '{"result":{"n":2}}' },
    ] });
    expect(items[0].body).toEqual({ result: { n: 1 } });
    expect(items[1].body).toEqual({ result: { n: 2 } });
  });

  it('throws on a response without serviced_requests', () => {
    expect(() => parseBatchResponse({ error: { message: 'Bad Request' } })).toThrow(/serviced_requests/);
  });
});

describe('client.batch', () => {
  it('sends a valid payload and returns results in request order', async () => {
    const calls = mockFetch((c) => {
      const reqs = c.body.rest_requests as Array<{ id: string }>;
      return ok({
        batch_request_id: c.body.batch_request_id,
        serviced_requests: reqs.slice().reverse().map((r) => ({ id: r.id, status_code: 200, body: b64(JSON.stringify({ result: r.id })), body_encoding: 'base64' })),
        unserviced_requests: [],
      });
    });
    const res = await client().batch([
      { method: 'GET', url: '/api/now/table/incident' },
      { id: 'mine', method: 'POST', url: '/api/now/table/incident', body: { a: 1 } },
    ]);
    expect(res.map((r) => r.body)).toEqual([{ result: 'req_0' }, { result: 'mine' }]);
    expect(calls[0].url).toBe('https://example.service-now.com/api/now/v1/batch');
    expect(calls[0].body.batch_request_id).toBeTruthy();
    expect(Array.isArray(calls[0].body.rest_requests[1].headers)).toBe(true);
    expect(JSON.parse(unb64(calls[0].body.rest_requests[1].body))).toEqual({ a: 1 });
  });

  it('splits more than 50 operations into several calls', async () => {
    const calls = mockFetch((c) => ok({
      serviced_requests: (c.body.rest_requests as Array<{ id: string }>).map((r) => ({ id: r.id, status_code: 200, body: b64('{}'), body_encoding: 'base64' })),
    }));
    const res = await client().batch(Array.from({ length: 120 }, (_, i) => ({ method: 'GET' as const, url: `/api/now/table/incident/${i}` })));
    expect(calls).toHaveLength(3);
    expect(res).toHaveLength(120);
    expect(res[119].id).toBe('req_119');
  });

  it('batchRequest keeps the MCP-style shape', async () => {
    mockFetch((c) => ok({
      serviced_requests: (c.body.rest_requests as Array<{ id: string }>).map((r) => ({ id: r.id, status_code: 201, body: b64('{"result":{"sys_id":"x"}}'), body_encoding: 'base64' })),
    }));
    const out = await client().batchRequest([{ id: 'one', method: 'post', url: '/api/now/table/incident', body: { a: 1 } }]);
    expect(out.total).toBe(1);
    expect(out.results[0]).toEqual({ id: 'one', status_code: 201, body: { result: { sys_id: 'x' } } });
  });
});
