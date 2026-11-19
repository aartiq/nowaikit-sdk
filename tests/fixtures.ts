import { vi } from 'vitest';
import { ServiceNowClient } from '../src/client.js';

export function client(extra: Record<string, unknown> = {}) {
  return new ServiceNowClient({
    instanceUrl: 'https://example.service-now.com',
    authMethod: 'basic',
    basic: { username: 'u', password: 'p' },
    maxRetries: 0,
    ...extra,
  });
}

export function ok(body: unknown, headers: Record<string, string> = {}, status = 200) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? 'OK' : 'Error',
    headers: { get: (k: string) => lower[k.toLowerCase()] ?? null },
    json: () => (body === undefined ? Promise.reject(new SyntaxError('Unexpected end of JSON input')) : Promise.resolve(body)),
    text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  };
}

export interface Call { url: string; method: string; body: any }

/** Install a fetch mock driven by a route function. Returns the recorded calls. */
export function mockFetch(route: (call: Call) => ReturnType<typeof ok>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn().mockImplementation((url: string, init: RequestInit = {}) => {
    let body: any = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep string */ } }
    const call = { url: String(url), method: String(init.method || 'GET'), body };
    calls.push(call);
    return Promise.resolve(route(call));
  }) as unknown as typeof fetch;
  return calls;
}
