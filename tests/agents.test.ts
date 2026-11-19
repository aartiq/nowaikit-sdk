import { describe, it, expect, afterEach } from 'vitest';
import {
  createServiceNowTools, defineTool, toAnthropicTools, runAnthropicToolUses, toClaudeAgentSdk, toOpenAIAgentsTools,
  toAiSdkTools, gatewayMcpConfig, zodShape, type AgentTool, type ZodLike,
} from '../src/agents.js';
import { client, ok, mockFetch } from './fixtures.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const byName = (tools: AgentTool[], name: string) => tools.find((t) => t.name === name)!;
const SYS = 'c'.repeat(32);

describe('createServiceNowTools', () => {
  it('returns read tools only by default', () => {
    const names = createServiceNowTools(client()).map((t) => t.name);
    expect(names).toEqual(['servicenow_query_records', 'servicenow_get_record', 'servicenow_aggregate', 'servicenow_search_knowledge']);
  });

  it('adds write tools with write: true, and honours include, exclude, prefix and extra tools', () => {
    const extra = defineTool({ name: 'my_tool', description: 'x', properties: {}, readOnly: true, execute: async () => 'hi' });
    const tools = createServiceNowTools(client(), { write: true, prefix: 'sn_', exclude: ['aggregate'], extraTools: [extra] });
    expect(tools.map((t) => t.name)).toEqual([
      'sn_query_records', 'sn_get_record', 'sn_search_knowledge', 'sn_create_incident', 'sn_update_incident', 'my_tool',
    ]);
    expect(createServiceNowTools(client(), { write: true, include: ['create_incident'] }).map((t) => t.name)).toEqual(['servicenow_create_incident']);
    expect(byName(tools, 'sn_create_incident').readOnly).toBe(false);
  });

  it('every schema is a closed object with valid required fields', () => {
    for (const t of createServiceNowTools(client(), { write: true })) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.additionalProperties).toBe(false);
      for (const r of t.inputSchema.required) expect(t.inputSchema.properties[r]).toBeDefined();
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
  });

  it('query_records clamps the limit and passes display values', async () => {
    const calls = mockFetch(() => ok({ result: [{ number: 'INC1' }] }, { 'X-Total-Count': '9' }));
    const tool = byName(createServiceNowTools(client(), { maxRecords: 20 }), 'servicenow_query_records');
    const out = await tool.execute({ table: 'incident', limit: 500, display_value: 'true', order_by: '-number' });
    const p = new URL(calls[0].url).searchParams;
    expect(p.get('sysparm_limit')).toBe('20');
    expect(p.get('sysparm_display_value')).toBe('true');
    expect(out).toEqual({ count: 1, total: 9, records: [{ number: 'INC1' }] });
  });

  it('enforces the table allowlist and query validation', async () => {
    mockFetch(() => ok({ result: [] }));
    const tools = createServiceNowTools(client(), { tables: ['incident'] });
    await expect(byName(tools, 'servicenow_query_records').execute({ table: 'sys_user' })).rejects.toMatchObject({ code: 'TABLE_NOT_ALLOWED' });
    await expect(byName(tools, 'servicenow_query_records').execute({ table: 'incident', query: 'javascript:gs.eval("x")' }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('search_knowledge searches published articles and returns snippets', async () => {
    const calls = mockFetch(() => ok({ result: [{ sys_id: SYS, number: 'KB1', short_description: 'Reset VPN', text: '<p>Open&nbsp;the <b>VPN</b> client</p>' }] }));
    const out: any = await byName(createServiceNowTools(client()), 'servicenow_search_knowledge').execute({ text: 'vpn ^reset' });
    expect(new URL(calls[0].url).searchParams.get('sysparm_query')).toBe('workflow_state=published^123TEXTQUERY321=vpn  reset');
    expect(out.articles[0]).toMatchObject({ number: 'KB1', title: 'Reset VPN', snippet: 'Open the VPN client' });
  });

  it('create_incident posts with input display values', async () => {
    const calls = mockFetch(() => ok({ result: { sys_id: SYS, number: 'INC9', short_description: 'Printer down', state: '1', priority: '4' } }));
    const out = await byName(createServiceNowTools(client(), { write: true }), 'servicenow_create_incident')
      .execute({ short_description: 'Printer down', caller_id: 'abel.tuter', urgency: '2' });
    expect(calls[0].method).toBe('POST');
    expect(new URL(calls[0].url).searchParams.get('sysparm_input_display_value')).toBe('true');
    expect(calls[0].body).toEqual({ short_description: 'Printer down', caller_id: 'abel.tuter', urgency: '2' });
    expect(out).toMatchObject({ number: 'INC9', sys_id: SYS });
  });

  it('update_incident resolves a number and adds a work note', async () => {
    const calls = mockFetch((c) => (c.method === 'GET' ? ok({ result: [{ sys_id: SYS }] }) : ok({ result: { sys_id: SYS, state: '2' } })));
    const out = await byName(createServiceNowTools(client(), { write: true }), 'servicenow_update_incident')
      .execute({ incident: 'INC0010001', fields: { state: 2 }, work_notes: 'Looking into it' });
    expect(new URL(calls[0].url).searchParams.get('sysparm_query')).toBe('number=INC0010001');
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].url).toContain(`/api/now/table/incident/${SYS}`);
    expect(calls[1].body).toEqual({ state: '2', work_notes: 'Looking into it' });
    expect(out).toMatchObject({ updated: true, state: '2' });
  });

  it('update_incident needs something to change', async () => {
    mockFetch(() => ok({ result: [] }));
    await expect(byName(createServiceNowTools(client(), { write: true }), 'servicenow_update_incident').execute({ incident: SYS }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('defineTool rejects names the frameworks would refuse', () => {
    expect(() => defineTool({ name: 'bad name', description: '', properties: {}, execute: async () => 1 })).toThrow(/Invalid tool name/);
  });
});

describe('Anthropic adapter', () => {
  it('maps tools and only marks closed schemas strict', () => {
    const defs = toAnthropicTools(createServiceNowTools(client(), { write: true }), { strict: true, deferLoading: true });
    const q = defs.find((d) => d.name === 'servicenow_query_records')!;
    const u = defs.find((d) => d.name === 'servicenow_update_incident')!;
    expect(q).toMatchObject({ strict: true, defer_loading: true });
    expect(q.input_schema.required).toEqual(['table']);
    expect(u.strict).toBeUndefined(); // free-form `fields` object
  });

  it('runs tool_use blocks and reports errors as tool results', async () => {
    mockFetch(() => ok({ result: { stats: { count: '3' } } }));
    const tools = createServiceNowTools(client());
    const results = await runAnthropicToolUses(tools, [
      { type: 'text' },
      { type: 'tool_use', id: 'a', name: 'servicenow_aggregate', input: { table: 'incident' } },
      { type: 'tool_use', id: 'b', name: 'servicenow_get_record', input: { table: 'incident', sys_id: 'bad' } },
      { type: 'tool_use', id: 'c', name: 'nope', input: {} },
    ]);
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({ type: 'tool_result', tool_use_id: 'a', content: '{"stats":{"count":"3"}}' });
    expect(results[1]).toMatchObject({ tool_use_id: 'b', is_error: true });
    expect(results[1].content).toContain('VALIDATION_ERROR');
    expect(results[2]).toMatchObject({ tool_use_id: 'c', is_error: true, content: 'Unknown tool: nope' });
  });
});

// A tiny zod stand-in that records what the adapter builds.
function fakeZod(): ZodLike {
  const node = (kind: string, extra: Record<string, unknown> = {}): any => ({
    kind, ...extra,
    describe(d: string) { return { ...this, description: d }; },
    optional() { return { ...this, isOptional: true }; },
    int() { return { ...this, isInt: true }; },
  });
  return {
    string: () => node('string'), number: () => node('number'), boolean: () => node('boolean'),
    enum: (v) => node('enum', { values: v }), array: (i) => node('array', { item: i }),
    object: (s) => node('object', { shape: s }), record: () => node('record'), unknown: () => node('unknown'),
  };
}

describe('Claude Agent SDK adapter', () => {
  it('builds an in-process server and pre-approves only read tools', async () => {
    mockFetch(() => ok({ result: { stats: { count: '1' } } }));
    const made: any[] = [];
    const helpers = {
      tool: (name: string, description: string, shape: any, handler: any, extras: any) => { const t = { name, description, shape, handler, extras }; made.push(t); return t; },
      createSdkMcpServer: (o: any) => ({ type: 'sdk', ...o }),
      z: fakeZod(),
    };
    const res = toClaudeAgentSdk(createServiceNowTools(client(), { write: true }), helpers);
    expect(res.mcpServers.servicenow.tools).toHaveLength(6);
    expect(res.allowedTools).toEqual([
      'mcp__servicenow__servicenow_query_records', 'mcp__servicenow__servicenow_get_record',
      'mcp__servicenow__servicenow_aggregate', 'mcp__servicenow__servicenow_search_knowledge',
    ]);
    const q = made.find((t) => t.name === 'servicenow_query_records');
    expect(q.shape.table.isOptional).toBeUndefined();
    expect(q.shape.limit).toMatchObject({ kind: 'number', isInt: true, isOptional: true });
    expect(q.shape.display_value).toMatchObject({ kind: 'enum', values: ['true', 'false', 'all'] });
    expect(q.extras.annotations.readOnlyHint).toBe(true);
    const u = made.find((t) => t.name === 'servicenow_update_incident');
    expect(u.shape.fields.kind).toBe('record');
    expect(u.extras.annotations.destructiveHint).toBe(true);

    const agg = made.find((t) => t.name === 'servicenow_aggregate');
    expect(await agg.handler({ table: 'incident' }, {})).toEqual({ content: [{ type: 'text', text: '{"stats":{"count":"1"}}' }] });
    expect(await agg.handler({ table: '1bad' }, {})).toMatchObject({ isError: true });
  });

  it('zodShape marks optional fields', () => {
    const shape = zodShape(fakeZod(), { type: 'object', properties: { a: { type: 'string' }, b: { type: 'boolean' } }, required: ['a'], additionalProperties: false });
    expect(shape.a.isOptional).toBeUndefined();
    expect(shape.b.isOptional).toBe(true);
  });
});

describe('OpenAI Agents adapter', () => {
  it('builds non-strict function tools with approval on writes', async () => {
    mockFetch(() => ok({ result: { stats: { count: '2' } } }));
    const out = toOpenAIAgentsTools(createServiceNowTools(client(), { write: true }), { tool: (o: any) => o });
    const create = out.find((t: any) => t.name === 'servicenow_create_incident');
    const agg = out.find((t: any) => t.name === 'servicenow_aggregate');
    expect(create).toMatchObject({ strict: false, needsApproval: true });
    expect(create.parameters.additionalProperties).toBe(true);
    expect(agg.needsApproval).toBe(false);
    expect(await agg.execute({ table: 'incident' })).toBe('{"stats":{"count":"2"}}');
    expect(await agg.execute('{"table":"incident"}')).toBe('{"stats":{"count":"2"}}');
    const noApprove = toOpenAIAgentsTools(createServiceNowTools(client(), { write: true }), { tool: (o: any) => o }, { approveWrites: false });
    expect(noApprove.every((t: any) => t.needsApproval === false)).toBe(true);
  });
});

describe('AI SDK adapter', () => {
  it('builds a ToolSet keyed by tool name', async () => {
    mockFetch(() => ok({ result: { stats: { count: '4' } } }));
    const set = toAiSdkTools(createServiceNowTools(client(), { write: true }), { tool: (o: any) => o, jsonSchema: (s: any) => ({ jsonSchema: s }) }, { approveWrites: true });
    expect(Object.keys(set)).toContain('servicenow_create_incident');
    expect(set.servicenow_create_incident.needsApproval).toBe(true);
    expect(set.servicenow_aggregate.needsApproval).toBeUndefined();
    expect(set.servicenow_aggregate.inputSchema.jsonSchema.required).toEqual(['table']);
    expect(await set.servicenow_aggregate.execute({ table: 'incident' })).toEqual({ stats: { count: '4' } });
    await expect(set.servicenow_get_record.execute({ table: 'incident', sys_id: 'x' })).rejects.toThrow(/VALIDATION_ERROR/);
  });
});

describe('gatewayMcpConfig', () => {
  const url = 'https://gateway.example.com/c/acme/prod/mcp';

  it('builds per-framework configs with a bearer token', () => {
    const cfg = gatewayMcpConfig({ url, token: 'tok' });
    expect(cfg.anthropic).toEqual({
      betas: ['mcp-client-2026-09-15'],
      mcp_servers: [{ type: 'url', url, name: 'nowaikit', authorization_token: 'tok' }],
      tools: [{ type: 'mcp_toolset', mcp_server_name: 'nowaikit' }],
    });
    expect(cfg.claudeAgentSdk).toEqual({
      mcpServers: { nowaikit: { type: 'http', url, headers: { Authorization: 'Bearer tok' } } },
      allowedTools: ['mcp__nowaikit__*'],
    });
    expect(cfg.openaiResponses).toEqual({ type: 'mcp', server_label: 'nowaikit', server_url: url, authorization: 'tok', require_approval: 'never' });
    expect(cfg.openaiAgents.hosted).toEqual({ serverLabel: 'nowaikit', serverUrl: url, authorization: 'tok', requireApproval: 'never' });
    expect(cfg.openaiAgents.streamableHttp).toEqual({ name: 'nowaikit', url, requestInit: { headers: { Authorization: 'Bearer tok' } } });
    expect(cfg.aiSdk).toEqual({ transport: { type: 'http', url, headers: { Authorization: 'Bearer tok' } } });
  });

  it('uses x-nowaikit-key for endpoint keys, and applies allowlists and approval', () => {
    const cfg = gatewayMcpConfig({ url, key: 'k1', name: 'sn', allowedTools: ['query_records'], requireApproval: true });
    expect(cfg.headers).toEqual({ 'x-nowaikit-key': 'k1' });
    expect(cfg.anthropic.mcp_servers[0].authorization_token).toBe('k1');
    expect(cfg.anthropic.tools[0]).toEqual({
      type: 'mcp_toolset', mcp_server_name: 'sn', default_config: { enabled: false }, configs: { query_records: { enabled: true } },
    });
    expect(cfg.claudeAgentSdk.allowedTools).toEqual([]);
    expect(cfg.openaiResponses).toMatchObject({ headers: { 'x-nowaikit-key': 'k1' }, require_approval: 'always', allowed_tools: ['query_records'] });
    expect(cfg.openaiResponses).not.toHaveProperty('authorization');
    expect(cfg.openaiAgents.hosted).toMatchObject({ headers: { 'x-nowaikit-key': 'k1' }, requireApproval: 'always', allowedTools: ['query_records'] });
  });

  it('refuses plain http except for localhost', () => {
    expect(() => gatewayMcpConfig({ url: 'http://gateway.example.com/mcp' })).toThrow(/https/);
    expect(gatewayMcpConfig({ url: 'http://localhost:8080/mcp' }).url).toBe('http://localhost:8080/mcp');
  });
});
