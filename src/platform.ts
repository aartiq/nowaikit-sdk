// nowaikit-sdk/platform: ATF suite runs and Instance Scan through the ServiceNow CI/CD API.
//
// Both run as CI/CD jobs: a POST starts the work and returns a progress id, and
// GET /api/sn_cicd/progress/{id} reports status (0 pending, 1 running, 2 successful,
// 3 failed, 4 canceled). The account needs the CI/CD REST API plugin (com.snc.cicd, active
// by default) and the sn_cicd.sys_ci_automation or admin role.
//
// Ported from the NowAIKit MCP server (run_atf_suite and the Instance Scan helpers).

import type { ServiceNowClient } from './client.js';
import type { ServiceNowRecord } from './types.js';
import { ServiceNowError } from './errors.js';
import { validateSysId, validateTableName, fieldValue } from './helpers.js';

const SYS_ID = /^[0-9a-f]{32}$/i;
const CICD_STATUS: Record<string, CicdStatus> = { '0': 'pending', '1': 'running', '2': 'successful', '3': 'failed', '4': 'canceled' };

export type CicdStatus = 'pending' | 'running' | 'successful' | 'failed' | 'canceled' | 'unknown';

export interface CicdProgress {
  progressId: string;
  status: CicdStatus;
  percent?: number;
  message?: string;
  error?: string;
  /** links.results.id (ATF suite result) when ServiceNow sends it. */
  resultsId?: string;
  /** links.source.id (for Instance Scan, the scan_result sys_id). */
  sourceId?: string;
  sourceUrl?: string;
  raw: unknown;
}

export interface WaitOptions {
  /** Poll interval (default 5000 ms). */
  pollMs?: number;
  /** Give up waiting after this long (default 15 minutes). The job keeps running in ServiceNow. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: CicdProgress) => void;
}

export const isFinalCicdStatus = (s: string): boolean => s === 'successful' || s === 'failed' || s === 'canceled';

const unwrap = (r: any) => (r && typeof r === 'object' && 'result' in r ? r.result : r);
const num = (v: unknown) => { const n = Number(fieldValue({ v } as Record<string, unknown>, 'v')); return Number.isFinite(n) ? n : 0; };
const val = (v: unknown) => fieldValue({ v } as Record<string, unknown>, 'v') ?? '';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function cicdStatus(p: any): CicdStatus {
  return CICD_STATUS[String(p?.status)] ?? ((String(p?.status_label || '').toLowerCase() || 'unknown') as CicdStatus);
}

function cicdUrl(client: ServiceNowClient, path: string): string {
  return `${client.getBaseUrl()}${path}`;
}

// ─── CI/CD progress ──────────────────────────────────────────────────────────

/** Read a CI/CD job's progress. */
export async function getCicdProgress(client: ServiceNowClient, progressId: string): Promise<CicdProgress> {
  if (!progressId) throw new ServiceNowError('progressId is required', 'INVALID_REQUEST');
  const p = unwrap(await client.apiRequest(cicdUrl(client, `/api/sn_cicd/progress/${encodeURIComponent(progressId)}`)));
  return {
    progressId,
    status: cicdStatus(p),
    percent: p?.percent_complete !== undefined ? Number(p.percent_complete) : undefined,
    message: p?.status_message || undefined,
    error: p?.error || undefined,
    resultsId: p?.links?.results?.id || undefined,
    sourceId: p?.links?.source?.id || undefined,
    sourceUrl: p?.links?.source?.url || undefined,
    raw: p,
  };
}

/** Ask ServiceNow to cancel a CI/CD job. */
export async function cancelCicdProgress(client: ServiceNowClient, progressId: string): Promise<void> {
  await client.apiRequest(cicdUrl(client, `/api/sn_cicd/progress/${encodeURIComponent(progressId)}/cancel`), { method: 'POST', body: '{}' });
}

/**
 * Poll a CI/CD job until it finishes. Returns the final progress, or the last progress seen
 * with `timedOut: true` when `timeoutMs` passes first (the job keeps running in ServiceNow).
 */
export async function waitForCicdProgress(client: ServiceNowClient, progressId: string, opts: WaitOptions = {}): Promise<CicdProgress & { timedOut: boolean }> {
  const pollMs = opts.pollMs ?? 5000;
  const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
  for (;;) {
    if (opts.signal?.aborted) throw new ServiceNowError('Wait aborted', 'ABORTED');
    const p = await getCicdProgress(client, progressId);
    opts.onProgress?.(p);
    if (isFinalCicdStatus(p.status)) return { ...p, timedOut: false };
    if (Date.now() >= deadline) return { ...p, timedOut: true };
    await sleep(pollMs);
  }
}

// ─── ATF ─────────────────────────────────────────────────────────────────────

export interface AtfRunOptions {
  /** Browser for UI steps, for example "chrome". */
  browserName?: string;
  browserVersion?: string;
  osName?: string;
  osVersion?: string;
  /** Run in the cloud runner instead of a scheduled client test runner. */
  isPerformanceRun?: boolean;
  runInCloud?: boolean;
}

export interface AtfRunStart {
  progressId?: string;
  status: CicdStatus;
  message?: string;
  raw: unknown;
}

export interface AtfSuiteSummary {
  status: CicdStatus;
  timedOut: boolean;
  progressId?: string;
  /** sys_atf_test_suite_result sys_id: list the tests with sys_atf_test_result?parent=<id>. */
  suiteResultSysId?: string;
  testSuiteStatus?: string;
  testSuiteDuration?: string;
  passed?: number;
  failed?: number;
  errors?: number;
  skipped?: number;
  message?: string;
  error?: string;
}

/**
 * Start an ATF test suite (POST /api/sn_cicd/testsuite/run). `suite` is a sys_id or a suite name.
 * ServiceNow can only run suites over REST, not single tests.
 */
export async function runAtfSuite(client: ServiceNowClient, suite: string, opts: AtfRunOptions = {}): Promise<AtfRunStart> {
  const s = String(suite || '').trim();
  if (!s) throw new ServiceNowError('suite (sys_id or name) is required', 'INVALID_REQUEST');
  const q = new URLSearchParams();
  q.set(SYS_ID.test(s) ? 'test_suite_sys_id' : 'test_suite_name', s);
  if (opts.browserName) q.set('browser_name', opts.browserName);
  if (opts.browserVersion) q.set('browser_version', opts.browserVersion);
  if (opts.osName) q.set('os_name', opts.osName);
  if (opts.osVersion) q.set('os_version', opts.osVersion);
  if (opts.isPerformanceRun !== undefined) q.set('is_performance_run', String(opts.isPerformanceRun));
  if (opts.runInCloud !== undefined) q.set('run_in_cloud', String(opts.runInCloud));
  let raw: any;
  try {
    raw = unwrap(await client.callNowAssist(`/api/sn_cicd/testsuite/run?${q.toString()}`, {}));
  } catch (e) {
    throw new ServiceNowError(
      `Could not start ATF suite ${s} through the CI/CD API (/api/sn_cicd/testsuite/run): ${e instanceof Error ? e.message : String(e)}. ` +
      'This needs the CI/CD REST API (com.snc.cicd) and the sn_cicd.sys_ci_automation or admin role.',
      'ATF_RUN_FAILED',
    );
  }
  return { progressId: raw?.links?.progress?.id, status: cicdStatus(raw), message: raw?.status_message || undefined, raw };
}

/** Read the summary of a finished suite run (GET /api/sn_cicd/testsuite/results/{id}). */
export async function getAtfSuiteResults(client: ServiceNowClient, resultsId: string): Promise<Record<string, any>> {
  return unwrap(await client.apiRequest(cicdUrl(client, `/api/sn_cicd/testsuite/results/${encodeURIComponent(resultsId)}`)));
}

/** Run an ATF suite and wait for the pass, fail, error and skip counts. */
export async function runAtfSuiteAndWait(client: ServiceNowClient, suite: string, opts: AtfRunOptions & WaitOptions = {}): Promise<AtfSuiteSummary> {
  const start = await runAtfSuite(client, suite, opts);
  if (!start.progressId) {
    return { status: start.status, timedOut: false, message: start.message ?? 'ServiceNow did not return a progress id', error: 'NO_PROGRESS_ID' };
  }
  const done = await waitForCicdProgress(client, start.progressId, opts);
  const base: AtfSuiteSummary = { status: done.status, timedOut: done.timedOut, progressId: start.progressId, message: done.message, error: done.error };
  if (done.timedOut || !done.resultsId) return base;
  let summary: Record<string, any> | undefined;
  try { summary = await getAtfSuiteResults(client, done.resultsId); } catch { /* summary is optional */ }
  return {
    ...base,
    suiteResultSysId: summary?.links?.results?.id || done.resultsId,
    testSuiteStatus: summary?.test_suite_status,
    testSuiteDuration: summary?.test_suite_duration,
    passed: summary ? num(summary.rolledup_test_success_count) : undefined,
    failed: summary ? num(summary.rolledup_test_failure_count) : undefined,
    errors: summary ? num(summary.rolledup_test_error_count) : undefined,
    skipped: summary ? num(summary.rolledup_test_skip_count) : undefined,
  };
}

// ─── Instance Scan ───────────────────────────────────────────────────────────

export type ScanType = 'full' | 'point' | 'suite' | 'combo' | 'scoped_apps' | 'update_sets';

export interface ScanSpec {
  scanType: ScanType;
  /** Suite name or sys_id (suite, scoped_apps, update_sets). */
  suite?: string;
  /** Saved scan_combo to re-run (combo). */
  comboSysId?: string;
  /** Record to scan (point). */
  targetTable?: string;
  targetSysId?: string;
  /** Application scopes to scan (scoped_apps). */
  appScopeSysIds?: string[];
  /** Update sets to scan (update_sets). */
  updateSetSysIds?: string[];
}

export interface ScanStart {
  scanType: ScanType;
  endpoint: string;
  progressId?: string;
  status: CicdStatus;
  message?: string;
  suite?: string;
  comboSysId?: string;
  raw: unknown;
}

export interface ScanResult {
  sys_id: string;
  number: string;
  state: string;
  scan_type: string;
  finding_count: number;
  execution_time_ms: number;
  created: string;
  /** Score per category (security, performance, upgradability, manageability, user_experience). */
  scores: Record<string, number>;
}

export interface ScanOutcome {
  status: CicdStatus;
  timedOut: boolean;
  progressId: string;
  message?: string;
  error?: string;
  result?: ScanResult;
}

export interface ScanFinding {
  sys_id: string;
  check: string;
  category: string;
  priority: string;
  table: string;
  record: string;
  details: string;
}

function stripHtml(s: unknown, max = 240): string {
  const t = String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

async function resolveSuite(client: ServiceNowClient, suite: string): Promise<{ sys_id: string; name: string }> {
  const s = String(suite || '').trim();
  if (!s) throw new ServiceNowError('suite (name or sys_id) is required for this scan type', 'INVALID_REQUEST');
  const resp = await client.queryRecords({ table: 'scan_check_suite', query: SYS_ID.test(s) ? `sys_id=${s}` : `name=${s}`, fields: 'sys_id,name', limit: 2 });
  if (!resp.records.length) throw new ServiceNowError(`Scan suite not found: ${s}`, 'NOT_FOUND');
  if (resp.records.length > 1) throw new ServiceNowError(`More than one suite is called "${s}". Pass its sys_id instead.`, 'INVALID_REQUEST');
  return { sys_id: val(resp.records[0].sys_id), name: val(resp.records[0].name) };
}

/** The saved combo that scans a suite on the whole instance, if the suite has been run before. */
async function findSuiteCombo(client: ServiceNowClient, suiteSysId: string): Promise<string | undefined> {
  const sources = await client.queryRecords({ table: 'scan_source', query: `table=scan_check_suite^record_id=${suiteSysId}`, fields: 'sys_id', limit: 20 });
  for (const src of sources.records) {
    const combos = await client.queryRecords({ table: 'scan_combo', query: `sourcesLIKE${val(src.sys_id)}^targetsISEMPTY`, fields: 'sys_id', limit: 1 });
    if (combos.records[0]) return val(combos.records[0].sys_id);
  }
  return undefined;
}

/**
 * Start an Instance Scan through the CI/CD API and return the progress id to poll.
 *
 * - full: every active check on the whole instance
 * - point: one record (`targetTable`, `targetSysId`)
 * - suite: re-runs the saved instance-wide scan for a suite (it must have been run once in the UI)
 * - combo: re-runs a saved scan_combo
 * - scoped_apps / update_sets: a suite against application scopes or update sets
 */
export async function startInstanceScan(client: ServiceNowClient, spec: ScanSpec): Promise<ScanStart> {
  let endpoint: string;
  let body: Record<string, unknown> = {};
  let suiteName: string | undefined;
  let combo = spec.comboSysId;
  switch (spec.scanType) {
    case 'full':
      endpoint = '/api/sn_cicd/instance_scan/full_scan';
      break;
    case 'point': {
      if (!spec.targetTable || !spec.targetSysId) throw new ServiceNowError('targetTable and targetSysId are required for a point scan', 'INVALID_REQUEST');
      validateTableName(spec.targetTable);
      validateSysId(spec.targetSysId);
      endpoint = `/api/sn_cicd/instance_scan/point_scan?target_table=${encodeURIComponent(spec.targetTable)}&target_sys_id=${encodeURIComponent(spec.targetSysId)}`;
      break;
    }
    case 'suite': {
      const suite = await resolveSuite(client, spec.suite ?? '');
      suiteName = suite.name;
      combo = await findSuiteCombo(client, suite.sys_id);
      if (!combo) {
        throw new ServiceNowError(
          `Suite "${suite.name}" has no saved instance-wide scan yet, and the CI/CD API can only re-run a saved one. ` +
          'Run the suite once from Instance Scan > Suites, or scan it against apps or update sets (scoped_apps, update_sets).',
          'INVALID_REQUEST');
      }
      endpoint = `/api/sn_cicd/instance_scan/suite_scan/combo/${combo}`;
      break;
    }
    case 'combo': {
      if (!combo) throw new ServiceNowError('comboSysId is required for a combo scan', 'INVALID_REQUEST');
      validateSysId(combo);
      endpoint = `/api/sn_cicd/instance_scan/suite_scan/combo/${combo}`;
      break;
    }
    case 'scoped_apps': {
      if (!spec.appScopeSysIds?.length) throw new ServiceNowError('appScopeSysIds is required for a scoped_apps scan', 'INVALID_REQUEST');
      spec.appScopeSysIds.forEach(validateSysId);
      const suite = await resolveSuite(client, spec.suite ?? '');
      suiteName = suite.name;
      endpoint = `/api/sn_cicd/instance_scan/suite_scan/${suite.sys_id}/scoped_apps`;
      body = { app_scope_sys_ids: spec.appScopeSysIds };
      break;
    }
    case 'update_sets': {
      if (!spec.updateSetSysIds?.length) throw new ServiceNowError('updateSetSysIds is required for an update_sets scan', 'INVALID_REQUEST');
      spec.updateSetSysIds.forEach(validateSysId);
      const suite = await resolveSuite(client, spec.suite ?? '');
      suiteName = suite.name;
      endpoint = `/api/sn_cicd/instance_scan/suite_scan/${suite.sys_id}/update_sets`;
      body = { update_set_sys_ids: spec.updateSetSysIds };
      break;
    }
    default:
      throw new ServiceNowError(`Unknown scanType: ${String((spec as { scanType?: unknown }).scanType)}`, 'INVALID_REQUEST');
  }
  let raw: any;
  try {
    raw = unwrap(await client.callNowAssist(endpoint, body));
  } catch (e) {
    throw new ServiceNowError(
      `Could not start the ${spec.scanType} scan through the CI/CD API (${endpoint.split('?')[0]}): ${e instanceof Error ? e.message : String(e)}. ` +
      'This needs the CI/CD REST API (com.snc.cicd) and the sn_cicd.sys_ci_automation or admin role.',
      'SCAN_START_FAILED');
  }
  return {
    scanType: spec.scanType,
    endpoint: endpoint.split('?')[0],
    progressId: raw?.links?.progress?.id,
    status: cicdStatus(raw),
    message: raw?.status_message || raw?.error || undefined,
    suite: suiteName,
    comboSysId: combo,
    raw,
  };
}

const RESULT_FIELDS = 'sys_id,number,state,scan_type,finding_count,execution_time,sys_created_on';

/** Get a scan result (by sys_id, SR number or CI/CD progress id) with its category scores. */
export async function getScanResult(client: ServiceNowClient, ref: string): Promise<ScanResult> {
  const r = String(ref || '').trim();
  if (!r) throw new ServiceNowError('A scan result sys_id, number or progress id is required', 'INVALID_REQUEST');
  if (!SYS_ID.test(r) && !/^[A-Za-z0-9]+$/.test(r)) throw new ServiceNowError(`Invalid scan result reference: ${r}`, 'VALIDATION_ERROR');
  const query = SYS_ID.test(r) ? `sys_id=${r}^ORprogress_id=${r}` : `number=${r}`;
  const resp = await client.queryRecords({ table: 'scan_result', query, fields: RESULT_FIELDS, limit: 1 });
  const row = resp.records[0];
  if (!row) throw new ServiceNowError(`Scan result not found: ${r}`, 'NOT_FOUND');
  const sysId = val(row.sys_id);
  const scores: Record<string, number> = {};
  try {
    const rows = await client.queryRecords({ table: 'scan_score', query: `result=${sysId}`, fields: 'category,score', limit: 50 });
    for (const s of rows.records) scores[val(s.category)] = num(s.score);
  } catch { /* scores are optional */ }
  return {
    sys_id: sysId,
    number: val(row.number),
    state: val(row.state),
    scan_type: val(row.scan_type),
    finding_count: num(row.finding_count),
    execution_time_ms: num(row.execution_time),
    created: val(row.sys_created_on),
    scores,
  };
}

/** Poll a scan until it finishes, then load the scan result and scores. */
export async function waitForInstanceScan(client: ServiceNowClient, progressId: string, opts: WaitOptions = {}): Promise<ScanOutcome> {
  const done = await waitForCicdProgress(client, progressId, opts);
  const out: ScanOutcome = { status: done.status, timedOut: done.timedOut, progressId, message: done.message, error: done.error };
  if (done.timedOut) return out;
  const sourceIsResult = done.sourceId && (!done.sourceUrl || done.sourceUrl.includes('scan_result'));
  try { out.result = await getScanResult(client, sourceIsResult ? done.sourceId! : progressId); } catch { /* the result record is optional */ }
  return out;
}

/** Start a scan and wait for its result. */
export async function runInstanceScan(client: ServiceNowClient, spec: ScanSpec, opts: WaitOptions = {}): Promise<ScanOutcome & { start: ScanStart }> {
  const start = await startInstanceScan(client, spec);
  if (!start.progressId) {
    return { start, status: start.status, timedOut: false, progressId: '', message: start.message ?? 'ServiceNow did not return a progress id', error: 'NO_PROGRESS_ID' };
  }
  return { start, ...(await waitForInstanceScan(client, start.progressId, opts)) };
}

/**
 * List the findings of a scan result, highest-priority checks first. Muted findings are left out unless
 * `includeMuted` is set. `category` filters on the check category (security, performance, ...).
 */
export async function listScanFindings(
  client: ServiceNowClient,
  resultSysId: string,
  opts: { limit?: number; category?: string; includeMuted?: boolean } = {},
): Promise<{ count: number; total?: number; findings: ScanFinding[] }> {
  validateSysId(resultSysId);
  const parts = [`result=${resultSysId}`];
  if (!opts.includeMuted) parts.push('muted=false');
  if (opts.category) {
    if (!/^[a-z_]+$/i.test(opts.category)) throw new ServiceNowError(`Invalid category: ${opts.category}`, 'VALIDATION_ERROR');
    parts.push(`check.category=${opts.category}`);
  }
  const resp = await client.queryRecords({
    table: 'scan_finding',
    query: parts.join('^'),
    fields: 'sys_id,check,check.name,check.category,check.priority,source_table,source,finding_details',
    limit: Math.min(opts.limit ?? 50, 1000),
    orderBy: 'check.priority',
  });
  return {
    count: resp.count,
    total: resp.total,
    findings: resp.records.map((f: ServiceNowRecord) => ({
      sys_id: val(f.sys_id),
      check: val(f['check.name']) || val(f.check),
      category: val(f['check.category']).toLowerCase(),
      priority: val(f['check.priority']),
      table: val(f.source_table),
      record: val(f.source),
      details: stripHtml(f.finding_details),
    })),
  };
}
