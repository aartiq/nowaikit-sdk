import { describe, it, expect, afterEach } from 'vitest';
import { fieldValue, fieldDisplayValue } from '../src/helpers.js';
import { client, ok, mockFetch } from './fixtures.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const params = (url: string) => new URL(url).searchParams;
const id = (n: number) => n.toString(16).padStart(32, '0');

describe('queryRecords options', () => {
  it('keeps the 2.2 defaults', async () => {
    const calls = mockFetch(() => ok({ result: [] }));
    await client().queryRecords({ table: 'incident' });
    const p = params(calls[0].url);
    expect(p.get('sysparm_exclude_reference_link')).toBe('true');
    expect(p.get('sysparm_limit')).toBe('10');
    expect(p.has('sysparm_display_value')).toBe(false);
    expect(p.has('sysparm_no_count')).toBe(false);
  });

  it('passes display value, view, no_count, domain and reference link options', async () => {
    const calls = mockFetch(() => ok({ result: [] }));
    await client().queryRecords({
      table: 'incident', displayValue: 'all', view: 'mobile', noCount: true, queryNoDomain: true, excludeReferenceLink: false,
      query: 'active=true', orderBy: '-number',
    });
    const p = params(calls[0].url);
    expect(p.get('sysparm_display_value')).toBe('all');
    expect(p.get('sysparm_view')).toBe('mobile');
    expect(p.get('sysparm_no_count')).toBe('true');
    expect(p.get('sysparm_query_no_domain')).toBe('true');
    expect(p.get('sysparm_exclude_reference_link')).toBe('false');
    expect(p.get('sysparm_query')).toBe('active=true^ORDERBYDESCnumber');
  });

  it('accepts boolean display values', async () => {
    const calls = mockFetch(() => ok({ result: [] }));
    await client().queryRecords({ table: 'incident', displayValue: true });
    expect(params(calls[0].url).get('sysparm_display_value')).toBe('true');
  });

  it('returns total from X-Total-Count', async () => {
    mockFetch(() => ok({ result: [{ sys_id: '1' }] }, { 'X-Total-Count': '705' }));
    const res = await client().queryRecords({ table: 'sys_user', limit: 1 });
    expect(res).toEqual({ count: 1, records: [{ sys_id: '1' }], total: 705 });
  });

  it('ignores X-Total-Count when noCount is set (it only counts the page then)', async () => {
    mockFetch(() => ok({ result: [{ sys_id: '1' }] }, { 'X-Total-Count': '1' }));
    const res = await client().queryRecords({ table: 'sys_user', limit: 1, noCount: true });
    expect(res.total).toBeUndefined();
  });

  it('leaves total undefined when the header is missing', async () => {
    mockFetch(() => ok({ result: [] }));
    const res = await client().queryRecords({ table: 'sys_user' });
    expect(res.total).toBeUndefined();
    expect('total' in res).toBe(false);
  });
});

describe('getRecord, createRecord and updateRecord options', () => {
  it('getRecord still accepts a field list string', async () => {
    const calls = mockFetch(() => ok({ result: { sys_id: id(1) } }));
    await client().getRecord('incident', id(1), 'number,state');
    expect(params(calls[0].url).get('sysparm_fields')).toBe('number,state');
  });

  it('getRecord accepts read options', async () => {
    const calls = mockFetch(() => ok({ result: { sys_id: id(1) } }));
    await client().getRecord('incident', id(1), { fields: 'number', displayValue: 'all' });
    expect(params(calls[0].url).get('sysparm_display_value')).toBe('all');
  });

  it('createRecord and updateRecord send write options only when given', async () => {
    const calls = mockFetch(() => ok({ result: { sys_id: id(1) } }));
    const sn = client();
    await sn.createRecord('incident', { short_description: 'x' });
    await sn.createRecord('incident', { caller_id: 'abel.tuter' }, { inputDisplayValue: true, fields: 'sys_id,number', displayValue: true });
    await sn.updateRecord('incident', id(1), { state: '2' }, { inputDisplayValue: true });
    expect(calls[0].url).toBe('https://example.service-now.com/api/now/table/incident');
    const p = params(calls[1].url);
    expect(p.get('sysparm_input_display_value')).toBe('true');
    expect(p.get('sysparm_fields')).toBe('sys_id,number');
    expect(p.get('sysparm_display_value')).toBe('true');
    expect(params(calls[2].url).get('sysparm_input_display_value')).toBe('true');
  });
});

describe('field helpers', () => {
  it('read raw and display values from either record shape', () => {
    const all = { state: { value: '2', display_value: 'In Progress' } };
    expect(fieldValue(all, 'state')).toBe('2');
    expect(fieldDisplayValue(all, 'state')).toBe('In Progress');
    expect(fieldValue({ state: '2' }, 'state')).toBe('2');
    expect(fieldDisplayValue({ state: '2' }, 'state')).toBe('2');
    expect(fieldValue({}, 'state')).toBeUndefined();
  });
});

describe('queryPage', () => {
  it('offset mode uses the total to decide hasMore', async () => {
    mockFetch(() => ok({ result: [{ sys_id: '1' }, { sys_id: '2' }] }, { 'X-Total-Count': '4' }));
    const page = await client().queryPage({ table: 'incident', limit: 2 });
    expect(page).toMatchObject({ hasMore: true, nextOffset: 2, total: 4 });
    const last = await client().queryPage({ table: 'incident', limit: 2, offset: 2 });
    expect(last.hasMore).toBe(false);
    expect(last.nextOffset).toBeUndefined();
  });

  it('keyset mode orders by sys_id and continues after the cursor', async () => {
    const calls = mockFetch(() => ok({ result: [{ sys_id: id(5) }, { sys_id: id(6) }] }));
    const page = await client().queryPage({ table: 'cmdb_ci', mode: 'keyset', limit: 2, query: 'active=true', fields: 'name', cursor: id(4) });
    const p = params(calls[0].url);
    expect(p.get('sysparm_query')).toBe(`active=true^sys_id>${id(4)}^ORDERBYsys_id`);
    expect(p.get('sysparm_fields')).toBe('name,sys_id');
    expect(p.has('sysparm_offset')).toBe(false);
    expect(page).toMatchObject({ hasMore: true, nextCursor: id(6) });
  });

  it('keyset mode reads sys_id from display_value=all records', async () => {
    mockFetch(() => ok({ result: [{ sys_id: { value: id(9), display_value: id(9) } }] }));
    const page = await client().queryPage({ table: 'cmdb_ci', mode: 'keyset', limit: 1, displayValue: 'all' });
    expect(page.nextCursor).toBe(id(9));
  });

  it('keyset mode rejects orderBy and bad cursors', async () => {
    await expect(client().queryPage({ table: 'incident', mode: 'keyset', orderBy: 'number' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client().queryPage({ table: 'incident', mode: 'keyset', cursor: 'nope' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('iterateRecords keyset mode', () => {
  it('walks a table by sys_id until a short page', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => id(i + 1));
    const calls = mockFetch((c) => {
      const q = params(c.url).get('sysparm_query') || '';
      const after = /sys_id>([0-9a-f]{32})/.exec(q)?.[1];
      const limit = Number(params(c.url).get('sysparm_limit'));
      const start = after ? rows.indexOf(after) + 1 : 0;
      return ok({ result: rows.slice(start, start + limit).map((s) => ({ sys_id: s })) });
    });
    const all = await client().getAllRecords({ table: 'cmdb_ci' }, { pageSize: 10, mode: 'keyset' });
    expect(all.map((r) => r.sys_id)).toEqual(rows);
    expect(calls).toHaveLength(3);
    // Count only on the first page
    expect(params(calls[0].url).has('sysparm_no_count')).toBe(false);
    expect(params(calls[1].url).get('sysparm_no_count')).toBe('true');
  });

  it('stops when the signal aborts', async () => {
    mockFetch(() => ok({ result: Array.from({ length: 2 }, (_, i) => ({ sys_id: id(i + 1) })) }));
    const ac = new AbortController();
    const seen: unknown[] = [];
    await expect((async () => {
      for await (const r of client().iterateRecords({ table: 'incident' }, { pageSize: 2, signal: ac.signal })) {
        seen.push(r);
        ac.abort();
      }
    })()).rejects.toMatchObject({ code: 'ABORTED' });
    expect(seen).toHaveLength(2);
  });
});
