import { describe, it, expect, afterEach } from 'vitest';
import {
  runAtfSuite, runAtfSuiteAndWait, getCicdProgress, waitForCicdProgress, startInstanceScan, runInstanceScan,
  getScanResult, listScanFindings,
} from '../src/platform.js';
import { client, ok, mockFetch } from './fixtures.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const R = 'e'.repeat(32);

describe('CI/CD progress', () => {
  it('maps numeric status and links', async () => {
    mockFetch(() => ok({ result: { status: '1', percent_complete: 40, status_message: 'Running', links: { results: { id: R } } } }));
    const p = await getCicdProgress(client(), 'p1');
    expect(p).toMatchObject({ progressId: 'p1', status: 'running', percent: 40, message: 'Running', resultsId: R });
  });

  it('waits until a final status, and reports a timeout without throwing', async () => {
    let n = 0;
    mockFetch(() => ok({ result: { status: n++ < 2 ? '1' : '2' } }));
    const done = await waitForCicdProgress(client(), 'p1', { pollMs: 1 });
    expect(done).toMatchObject({ status: 'successful', timedOut: false });
    expect(n).toBe(3);

    mockFetch(() => ok({ result: { status: '0' } }));
    const slow = await waitForCicdProgress(client(), 'p1', { pollMs: 1, timeoutMs: 5 });
    expect(slow).toMatchObject({ status: 'pending', timedOut: true });
  });
});

describe('ATF', () => {
  it('starts a suite by sys_id or by name', async () => {
    const calls = mockFetch(() => ok({ result: { status: '0', links: { progress: { id: 'p9' } } } }));
    const byId = await runAtfSuite(client(), A, { browserName: 'chrome' });
    await runAtfSuite(client(), 'Smoke tests');
    const u0 = new URL(calls[0].url);
    expect(u0.pathname).toBe('/api/sn_cicd/testsuite/run');
    expect(calls[0].method).toBe('POST');
    expect(u0.searchParams.get('test_suite_sys_id')).toBe(A);
    expect(u0.searchParams.get('browser_name')).toBe('chrome');
    expect(new URL(calls[1].url).searchParams.get('test_suite_name')).toBe('Smoke tests');
    expect(byId).toMatchObject({ progressId: 'p9', status: 'pending' });
  });

  it('runs and waits for the rolled-up counts', async () => {
    mockFetch((c) => {
      if (c.url.includes('/testsuite/run')) return ok({ result: { status: '0', links: { progress: { id: 'p9' } } } });
      if (c.url.includes('/progress/p9')) return ok({ result: { status: '3', status_message: 'Suite failed', links: { results: { id: R } } } });
      return ok({ result: { test_suite_status: 'failure', test_suite_duration: '12 Seconds', rolledup_test_success_count: 4, rolledup_test_failure_count: 1, rolledup_test_error_count: 0, rolledup_test_skip_count: 2 } });
    });
    const r = await runAtfSuiteAndWait(client(), A, { pollMs: 1 });
    expect(r).toEqual({
      status: 'failed', timedOut: false, progressId: 'p9', message: 'Suite failed', error: undefined, suiteResultSysId: R,
      testSuiteStatus: 'failure', testSuiteDuration: '12 Seconds', passed: 4, failed: 1, errors: 0, skipped: 2,
    });
  });

  it('turns a CI/CD failure into ATF_RUN_FAILED', async () => {
    mockFetch(() => ok({ error: { message: 'User Not Authorized' } }, {}, 403));
    await expect(runAtfSuite(client(), A)).rejects.toMatchObject({ code: 'ATF_RUN_FAILED' });
  });
});

describe('Instance Scan', () => {
  it('starts full and point scans on the right endpoints', async () => {
    const calls = mockFetch(() => ok({ result: { status: '0', links: { progress: { id: 'p1' } } } }));
    const full = await startInstanceScan(client(), { scanType: 'full' });
    await startInstanceScan(client(), { scanType: 'point', targetTable: 'sys_script', targetSysId: A });
    expect(full).toMatchObject({ endpoint: '/api/sn_cicd/instance_scan/full_scan', progressId: 'p1', status: 'pending' });
    const u = new URL(calls[1].url);
    expect(u.pathname).toBe('/api/sn_cicd/instance_scan/point_scan');
    expect(u.searchParams.get('target_table')).toBe('sys_script');
    expect(u.searchParams.get('target_sys_id')).toBe(A);
  });

  it('resolves a suite for scoped_apps scans and sends the scope ids', async () => {
    const calls = mockFetch((c) => {
      if (c.url.includes('scan_check_suite')) return ok({ result: [{ sys_id: B, name: 'Security' }] });
      return ok({ result: { status: '0', links: { progress: { id: 'p2' } } } });
    });
    const s = await startInstanceScan(client(), { scanType: 'scoped_apps', suite: 'Security', appScopeSysIds: [A] });
    expect(s.suite).toBe('Security');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(new URL(post.url).pathname).toBe(`/api/sn_cicd/instance_scan/suite_scan/${B}/scoped_apps`);
    expect(post.body).toEqual({ app_scope_sys_ids: [A] });
  });

  it('re-runs a suite through its saved combo, or explains why it cannot', async () => {
    const calls = mockFetch((c) => {
      if (c.url.includes('scan_check_suite')) return ok({ result: [{ sys_id: B, name: 'Security' }] });
      if (c.url.includes('scan_source')) return ok({ result: [{ sys_id: A }] });
      if (c.url.includes('scan_combo')) return ok({ result: [{ sys_id: R }] });
      return ok({ result: { status: '0', links: { progress: { id: 'p3' } } } });
    });
    const s = await startInstanceScan(client(), { scanType: 'suite', suite: 'Security' });
    expect(s.comboSysId).toBe(R);
    expect(new URL(calls[calls.length - 1].url).pathname).toBe(`/api/sn_cicd/instance_scan/suite_scan/combo/${R}`);

    mockFetch((c) => (c.url.includes('scan_check_suite') ? ok({ result: [{ sys_id: B, name: 'Security' }] }) : ok({ result: [] })));
    await expect(startInstanceScan(client(), { scanType: 'suite', suite: 'Security' })).rejects.toThrow(/no saved instance-wide scan/);
  });

  it('validates scan specs before calling ServiceNow', async () => {
    const calls = mockFetch(() => ok({ result: {} }));
    await expect(startInstanceScan(client(), { scanType: 'point', targetTable: 'sys_script' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(startInstanceScan(client(), { scanType: 'combo', comboSysId: 'x' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(startInstanceScan(client(), { scanType: 'update_sets', suite: 'S' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls).toHaveLength(0);
  });

  it('runs a scan and loads the result with scores', async () => {
    mockFetch((c) => {
      if (c.url.includes('/full_scan')) return ok({ result: { status: '0', links: { progress: { id: 'p4' } } } });
      if (c.url.includes('/progress/p4')) return ok({ result: { status: '2', links: { source: { id: R, url: 'https://x/scan_result.do' } } } });
      if (c.url.includes('/table/scan_result')) return ok({ result: [{ sys_id: R, number: 'SR1', state: 'complete', scan_type: 'full_scan', finding_count: '12', execution_time: '3000', sys_created_on: 'now' }] });
      if (c.url.includes('/table/scan_score')) return ok({ result: [{ category: 'security', score: '91' }, { category: 'overall', score: '88' }] });
      return ok({ result: [] });
    });
    const out = await runInstanceScan(client(), { scanType: 'full' }, { pollMs: 1 });
    expect(out.status).toBe('successful');
    expect(out.result).toEqual({
      sys_id: R, number: 'SR1', state: 'complete', scan_type: 'full_scan', finding_count: 12, execution_time_ms: 3000, created: 'now',
      scores: { security: 91, overall: 88 },
    });
  });

  it('getScanResult accepts a number and rejects odd references', async () => {
    const calls = mockFetch(() => ok({ result: [{ sys_id: R, number: 'SR1' }] }));
    await getScanResult(client(), 'SR1');
    expect(new URL(calls[0].url).searchParams.get('sysparm_query')).toBe('number=SR1');
    await expect(getScanResult(client(), 'SR1^ORactive=true')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('lists findings with check details', async () => {
    const calls = mockFetch(() => ok({ result: [{ sys_id: A, 'check.name': 'Hard-coded sys_id', 'check.category': 'Manageability', 'check.priority': '2', source_table: 'sys_script', source: B, finding_details: '<b>Line 3</b>' }] }, { 'X-Total-Count': '40' }));
    const res = await listScanFindings(client(), R, { limit: 1, category: 'manageability' });
    expect(new URL(calls[0].url).searchParams.get('sysparm_query')).toBe(`result=${R}^muted=false^check.category=manageability^ORDERBYcheck.priority`);
    expect(res).toEqual({ count: 1, total: 40, findings: [{ sys_id: A, check: 'Hard-coded sys_id', category: 'manageability', priority: '2', table: 'sys_script', record: B, details: 'Line 3' }] });
  });
});
