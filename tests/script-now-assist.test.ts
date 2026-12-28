import { describe, it, expect, afterEach } from 'vitest';
import { NowAssistClient } from '../src/now-assist.js';
import { client, ok, mockFetch } from './fixtures.js';

const originalFetch = globalThis.fetch;
const originalEnv = process.env.SCRIPT_EXEC_ENDPOINT;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalEnv === undefined) delete process.env.SCRIPT_EXEC_ENDPOINT;
  else process.env.SCRIPT_EXEC_ENDPOINT = originalEnv;
});

const SYS = 'a'.repeat(32);
const CAP = 'b'.repeat(32);

describe('executeScript', () => {
  it('posts to the configured script endpoint', async () => {
    const calls = mockFetch(() => ok({ result: 42 }));
    const res = await client({ scriptExecEndpoint: '/api/x_acme/exec' }).executeScript('return 42;', 'x_acme');
    expect(calls[0].url).toBe('https://example.service-now.com/api/x_acme/exec');
    expect(calls[0].body).toEqual({ script: 'return 42;', scope: 'x_acme' });
    expect(res).toMatchObject({ ok: true, result: 42, output: 42, via: 'endpoint', scope: 'x_acme' });
  });

  it('falls back to SCRIPT_EXEC_ENDPOINT from the environment', async () => {
    process.env.SCRIPT_EXEC_ENDPOINT = 'api/x_env/exec';
    const calls = mockFetch(() => ok({ result: 'hi' }));
    await client().executeScript('return "hi";');
    expect(calls[0].url).toBe('https://example.service-now.com/api/x_env/exec');
  });

  it('runs through a one-time scheduled job and cleans up the result property', async () => {
    delete process.env.SCRIPT_EXEC_ENDPOINT;
    let polls = 0;
    const calls = mockFetch((c) => {
      if (c.method === 'POST' && c.url.includes('/table/sysauto_script')) return ok({ result: { sys_id: SYS } });
      if (c.method === 'GET' && c.url.includes('/table/sys_user_preference')) {
        polls++;
        return ok({ result: polls < 2 ? [] : [{ sys_id: SYS, value: JSON.stringify({ ok: true, result: { n: 3 }, error: null }) }] });
      }
      if (c.method === 'DELETE') return ok(undefined, {}, 204);
      return ok({ result: [] });
    });
    const res = await client().executeScript('return { n: 3 };', undefined, { pollIntervalMs: 1, timeoutMs: 2000 });
    expect(res).toMatchObject({ ok: true, result: { n: 3 }, via: 'scheduled-job', scope: 'global' });

    const job = calls.find((c) => c.url.includes('/table/sysauto_script'))!;
    expect(job.body.run_type).toBe('once');
    expect(job.body.script).toContain('return { n: 3 };');
    expect(job.body.script).toContain('__p.name = "nowaikit.exec.');
    expect(job.body.script).toContain('deleteRecord()');
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes(`/table/sys_user_preference/${SYS}`))).toBe(true);
    // Never the old, non-existent table
    expect(calls.some((c) => c.url.includes('sys_script_execution'))).toBe(false);
  });

  it('reports a script error without throwing', async () => {
    delete process.env.SCRIPT_EXEC_ENDPOINT;
    mockFetch((c) => {
      if (c.url.includes('/table/sysauto_script')) return ok({ result: { sys_id: SYS } });
      if (c.method === 'GET') return ok({ result: [{ sys_id: SYS, value: JSON.stringify({ ok: false, result: null, error: 'ReferenceError: x' }) }] });
      return ok(undefined, {}, 204);
    });
    const res = await client().executeScript('x.y();', undefined, { pollIntervalMs: 1 });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('ReferenceError: x');
  });

  it('throws SCRIPT_EXEC_UNAVAILABLE when the job cannot be created', async () => {
    delete process.env.SCRIPT_EXEC_ENDPOINT;
    mockFetch(() => ok({ error: { message: 'Insufficient rights' } }, {}, 403));
    await expect(client().executeScript('return 1;')).rejects.toMatchObject({ code: 'SCRIPT_EXEC_UNAVAILABLE' });
  });

  it('throws SCRIPT_EXEC_TIMEOUT when no result arrives', async () => {
    delete process.env.SCRIPT_EXEC_ENDPOINT;
    mockFetch((c) => (c.method === 'POST' ? ok({ result: { sys_id: SYS } }) : ok({ result: [] })));
    await expect(client().executeScript('return 1;', undefined, { pollIntervalMs: 1, timeoutMs: 20 }))
      .rejects.toMatchObject({ code: 'SCRIPT_EXEC_TIMEOUT' });
  });

  it('rejects an empty script', async () => {
    await expect(client().executeScript('  ')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

describe('deleteRecord', () => {
  it('treats 204 No Content as success and does not retry', async () => {
    const calls = mockFetch(() => ok(undefined, {}, 204));
    await expect(client({ maxRetries: 2, retryDelayMs: 1 }).deleteRecord('incident', SYS)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe('NowAssistClient', () => {
  it('lists skills from sn_nowassist_skill_config', async () => {
    const calls = mockFetch(() => ok({ result: [{ sys_id: SYS, name: 'Summarize' }] }));
    const res = await new NowAssistClient(client()).listSkills(true);
    expect(res).toEqual({ count: 1, skills: [{ sys_id: SYS, name: 'Summarize' }] });
    expect(calls[0].url).toContain('/api/now/table/sn_nowassist_skill_config');
    expect(decodeURIComponent(calls[0].url)).toContain('active=true');
    expect(calls[0].url).not.toContain('now_assist/skills');
  });

  it('maps a missing plugin to PLUGIN_NOT_ACTIVE', async () => {
    mockFetch(() => ok({ error: { message: 'Invalid table sn_nowassist_skill_config' } }, {}, 400));
    await expect(new NowAssistClient(client()).listSkills()).rejects.toMatchObject({ code: 'PLUGIN_NOT_ACTIVE' });
  });

  it('runs a skill through OneExtendUtil via a server script', async () => {
    const calls = mockFetch((c) => {
      if (c.url.includes('sn_nowassist_skill_config')) {
        return ok({ result: [{ sys_id: SYS, name: 'Summarize', skill_table: 'sys_one_extend_capability', skill_id: CAP }] });
      }
      if (c.url.includes('/x_acme/exec')) {
        return ok({ result: { capabilities: { [CAP]: { response: { result: JSON.stringify({ model_output: 'A summary' }) } } } } });
      }
      return ok({ result: [] });
    });
    const run = await new NowAssistClient(client({ scriptExecEndpoint: '/api/x_acme/exec' })).executeSkill(SYS, { text: 'hello' });
    expect(run).toMatchObject({ skill_name: 'Summarize', capability_id: CAP, skill_config_id: SYS, result: 'A summary', error: null });
    const exec = calls.find((c) => c.url.includes('/x_acme/exec'))!;
    expect(exec.body.script).toContain('sn_one_extend.OneExtendUtil.execute(');
    expect(exec.body.script).toContain(`"capabilityId":"${CAP}"`);
  });

  it('refuses skills that are not OneExtend capabilities', async () => {
    mockFetch(() => ok({ result: [{ sys_id: SYS, name: 'Legacy', skill_table: 'sys_gen_ai_skill', skill_id: CAP }] }));
    await expect(new NowAssistClient(client()).executeSkill(SYS, {})).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });

  it('runs AI Search through /api/now/aisa/search', async () => {
    const calls = mockFetch((c) => {
      if (c.url.includes('sys_search_context_config')) return ok({ result: [{ sys_id: SYS, name: 'Portal search' }] });
      return ok({ result: { search: { searchResults: [
        { sysId: '1', table: 'kb_knowledge', title: 'Reset <highlight>VPN</highlight>', text: 't', columns: [{ fieldName: 'number', value: 'KB1' }] },
        { sysId: '2', table: 'sc_cat_item', title: 'VPN access', text: 'u', columns: [] },
      ] } } });
    });
    const res = await new NowAssistClient(client()).aiSearch('vpn', { tables: ['kb_knowledge'] });
    expect(res.count).toBe(1);
    expect(res.results[0]).toEqual({ sys_id: '1', table: 'kb_knowledge', title: 'Reset VPN', text: 't', fields: { number: 'KB1' } });
    expect(calls[1].url).toBe('https://example.service-now.com/api/now/aisa/search');
  });

  it('throws NOT_SUPPORTED for the removed conversation methods', async () => {
    const na = new NowAssistClient(client());
    await expect(na.createConversation('x')).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    await expect(na.sendMessage('c', 'hi')).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });
});
