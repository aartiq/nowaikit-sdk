import { afterEach, describe, expect, it } from 'vitest';
import { parseBatchResponse } from '../src/batch.js';
import { client, mockFetch, ok } from './fixtures.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('stored secrets stay out of every answer', () => {
  it('drops the password hash of a user, also through a reference', async () => {
    mockFetch(() => ok({ result: [{ user_name: 'a', user_password: 'hash', 'manager.user_password': { value: 'hash', display_value: '***' } }] }));
    const { records } = await client().queryRecords({ table: 'sys_user' });
    expect(records[0]).toEqual({ user_name: 'a' });
  });

  it('drops the value of a secret property and keeps the others', async () => {
    mockFetch(() => ok({ result: [{ name: 'x.api_key', value: 's' }, { name: 'glide.product.name', value: 'v' }] }));
    const { records } = await client().queryRecords({ table: 'sys_properties' });
    expect(records).toEqual([{ name: 'x.api_key' }, { name: 'glide.product.name', value: 'v' }]);
  });

  it('does the same inside a batch', () => {
    const body = Buffer.from(JSON.stringify({ result: [{ user_name: 'a', user_password: 'hash' }] })).toString('base64');
    const [item] = parseBatchResponse({ serviced_requests: [{ id: '1', status_code: 200, body, body_encoding: 'base64' }] });
    expect(item.body).toEqual({ result: [{ user_name: 'a' }] });
  });
});
