import { describe, it, expect, afterEach } from 'vitest';
import { client, ok, mockFetch } from './fixtures.js';
import { ServiceNowError } from '../src/errors.js';
import type { RecordHistory } from '../src/index.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const SYS_ID = 'a'.repeat(32);
const params = (url: string) => new URL(url).searchParams;
const tableOf = (url: string) => new URL(url).pathname.split('/').pop();

describe('getRecordHistory', () => {
  it('reads sys_audit for one record, newest first, and journal entries on the first page', async () => {
    const calls = mockFetch((c) => {
      if (tableOf(c.url) === 'sys_audit') {
        return ok({ result: [
          { fieldname: 'priority', oldvalue: '3', newvalue: '1', user: 'abel.tuter', sys_created_on: '2026-12-18 10:00:00', reason: '', record_checkpoint: '4' },
          { fieldname: 'state', oldvalue: '1', newvalue: '2', user: '', sys_created_by: 'beth.anglin', sys_created_on: '2026-12-17 09:00:00', reason: 'bulk', record_checkpoint: '' },
        ] }, { 'X-Total-Count': '2' });
      }
      return ok({ result: [{ element: 'work_notes', value: 'Checked', sys_created_by: 'abel.tuter', sys_created_on: '2026-12-18 10:01:00' }] });
    });

    const h: RecordHistory = await client().getRecordHistory('incident', SYS_ID.toUpperCase());

    expect(tableOf(calls[0].url)).toBe('sys_audit');
    expect(calls[0].method).toBe('GET');
    expect(params(calls[0].url).get('sysparm_query')).toBe(`documentkey=${SYS_ID}^tablename=incident^ORDERBYDESCsys_created_on^ORDERBYDESCrecord_checkpoint`);
    expect(params(calls[0].url).get('sysparm_limit')).toBe('50');
    expect(h.changes).toEqual([
      { when: '2026-12-18 10:00:00', user: 'abel.tuter', field: 'priority', oldValue: '3', newValue: '1', update: 4 },
      { when: '2026-12-17 09:00:00', user: 'beth.anglin', field: 'state', oldValue: '1', newValue: '2', reason: 'bulk' },
    ]);
    expect(h).toMatchObject({ table: 'incident', sysId: SYS_ID, count: 2, total: 2, offset: 0, limit: 50 });
    expect(h.nextOffset).toBeUndefined();
    expect(tableOf(calls[1].url)).toBe('sys_journal_field');
    expect(params(calls[1].url).get('sysparm_query')).toBe(`element_id=${SYS_ID}^elementINwork_notes,comments^ORDERBYDESCsys_created_on`);
    expect(h.journal).toEqual([{ when: '2026-12-18 10:01:00', user: 'abel.tuter', field: 'work_notes', text: 'Checked' }]);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('finds the record by number and applies the filters and paging', async () => {
    const calls = mockFetch((c) => {
      if (tableOf(c.url) === 'incident') return ok({ result: [{ sys_id: SYS_ID, number: 'INC0010062' }] });
      return ok({ result: [{ fieldname: 'priority', oldvalue: '3', newvalue: '2', user: 'abel.tuter', sys_created_on: '2026-12-18 10:00:00' }] }, { 'X-Total-Count': '30' });
    });

    const h = await client().getRecordHistory('incident', 'INC0010062', { field: 'priority', user: 'abel.tuter', since: '2026-12-01', limit: 1, offset: 5 });

    expect(params(calls[0].url).get('sysparm_query')).toBe('number=INC0010062');
    expect(params(calls[1].url).get('sysparm_query')).toBe(
      `documentkey=${SYS_ID}^tablename=incident^fieldname=priority^sys_created_by=abel.tuter^sys_created_on>=2026-12-01^ORDERBYDESCsys_created_on^ORDERBYDESCrecord_checkpoint`,
    );
    expect(params(calls[1].url).get('sysparm_offset')).toBe('5');
    expect(h).toMatchObject({ number: 'INC0010062', sysId: SYS_ID, total: 30, nextOffset: 6 });
    // Not the first page and not a journal field: no journal read.
    expect(calls).toHaveLength(2);
    expect(h.journal).toBeUndefined();
  });

  it('caps the page size and skips the journal when asked', async () => {
    const calls = mockFetch(() => ok({ result: [] }));
    const h = await client().getRecordHistory('incident', SYS_ID, { limit: 5000, includeJournal: false });
    expect(params(calls[0].url).get('sysparm_limit')).toBe('200');
    expect(calls).toHaveLength(1);
    expect(h.changes).toEqual([]);
  });

  it('refuses values that could change the query', async () => {
    const calls = mockFetch(() => ok({ result: [] }));
    const sn = client();
    await expect(sn.getRecordHistory('incident^x', SYS_ID)).rejects.toBeInstanceOf(ServiceNowError);
    await expect(sn.getRecordHistory('incident', 'INC1^ORactive=true')).rejects.toBeInstanceOf(ServiceNowError);
    await expect(sn.getRecordHistory('incident', SYS_ID, { field: 'priority^ORfieldname=x' })).rejects.toBeInstanceOf(ServiceNowError);
    await expect(sn.getRecordHistory('incident', SYS_ID, { user: 'a^ORsys_created_by=b' })).rejects.toBeInstanceOf(ServiceNowError);
    await expect(sn.getRecordHistory('incident', SYS_ID, { since: 'yesterday' })).rejects.toBeInstanceOf(ServiceNowError);
    await expect(sn.getRecordHistory('incident', '')).rejects.toBeInstanceOf(ServiceNowError);
    expect(calls).toHaveLength(0);
  });

  it('says when no record has that number', async () => {
    mockFetch(() => ok({ result: [] }));
    await expect(client().getRecordHistory('incident', 'INC9999999')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('still returns the audit rows when sys_journal_field is not readable', async () => {
    mockFetch((c) => (tableOf(c.url) === 'sys_audit'
      ? ok({ result: [{ fieldname: 'state', oldvalue: '1', newvalue: '2', user: 'u', sys_created_on: 't' }] })
      : ok({ error: { message: 'User Not Authorized' } }, {}, 403)));
    const h = await client().getRecordHistory('incident', SYS_ID);
    expect(h.count).toBe(1);
    expect(h.journal).toBeUndefined();
  });
});
