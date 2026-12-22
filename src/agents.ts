// nowaikit-sdk/agents: ServiceNow tools for agent frameworks.
//
// createServiceNowTools() builds a small, typed set of framework-neutral tools bound to a
// ServiceNowClient. Adapters then hand them to:
//   - the Anthropic Messages API (toAnthropicTools + runAnthropicToolUse)
//   - the Claude Agent SDK (toClaudeAgentSdk)
//   - the OpenAI Agents SDK (toOpenAIAgentsTools)
//   - the Vercel AI SDK (toAiSdkTools)
// gatewayMcpConfig() returns the hosted NowAIKit gateway as a remote MCP server for each of them.
//
// No framework is imported here. Each adapter takes the framework's own helper functions
// (for example `tool` from "ai") as arguments, so the SDK keeps zero runtime dependencies.

import type { ServiceNowClient } from './client.js';
import type { ServiceNowRecord } from './types.js';
import { ServiceNowError } from './errors.js';
import { validateTableName, validateSysId, validateQuery } from './helpers.js';

// ─── Tool model ──────────────────────────────────────────────────────────────

export type JsonSchemaProperty =
  | { type: 'string'; description?: string; enum?: string[] }
  | { type: 'number' | 'integer'; description?: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items: JsonSchemaProperty }
  | { type: 'object'; description?: string; properties?: Record<string, JsonSchemaProperty>; required?: string[]; additionalProperties?: boolean };

export interface JsonObjectSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
  additionalProperties: boolean;
}

/** A framework-neutral tool. */
export interface AgentTool<Input = any, Output = unknown> {
  name: string;
  description: string;
  inputSchema: JsonObjectSchema;
  /** True when the tool only reads data. Adapters use it for read-only hints and approvals. */
  readOnly: boolean;
  execute(input: Input): Promise<Output>;
}

/**
 * Define your own tool so the adapters can hand it to any framework next to the built-in ones.
 * The schema is plain JSON Schema (an object with properties).
 */
export function defineTool<Input = any, Output = unknown>(tool: {
  name: string;
  description: string;
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  readOnly?: boolean;
  execute(input: Input): Promise<Output>;
}): AgentTool<Input, Output> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) {
    throw new ServiceNowError(`Invalid tool name "${tool.name}": use 1 to 64 letters, digits, _ or -`, 'VALIDATION_ERROR');
  }
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: { type: 'object', properties: tool.properties, required: tool.required ?? [], additionalProperties: false },
    readOnly: tool.readOnly ?? false,
    execute: tool.execute,
  };
}

// ─── Built-in ServiceNow tools ───────────────────────────────────────────────

export type ServiceNowToolName =
  | 'query_records'
  | 'get_record'
  | 'aggregate'
  | 'search_knowledge'
  | 'create_incident'
  | 'update_incident';

export interface ServiceNowToolOptions {
  /** Include the write tools (create_incident, update_incident). Default false. */
  write?: boolean;
  /** Only these tools (names without prefix). */
  include?: ServiceNowToolName[];
  /** Leave these tools out (names without prefix). */
  exclude?: ServiceNowToolName[];
  /** Prefix for tool names. Default "servicenow_". */
  prefix?: string;
  /** Tables the generic table tools may read. Default: any table the account can read. */
  tables?: string[];
  /** Upper bound for `limit` on list tools. Default 50, max 1000. */
  maxRecords?: number;
  /** Your own tools (see defineTool), appended to the list. */
  extraTools?: AgentTool[];
}

export interface QueryRecordsInput {
  table: string;
  query?: string;
  fields?: string;
  limit?: number;
  order_by?: string;
  display_value?: 'true' | 'false' | 'all';
}
export interface GetRecordInput { table: string; sys_id: string; fields?: string; display_value?: 'true' | 'false' | 'all' }
export interface AggregateInput { table: string; aggregate?: string; group_by?: string; query?: string; having?: string }
export interface SearchKnowledgeInput { text: string; limit?: number; knowledge_base?: string }
export interface CreateIncidentInput {
  short_description: string;
  description?: string;
  caller_id?: string;
  urgency?: '1' | '2' | '3';
  impact?: '1' | '2' | '3';
  category?: string;
  assignment_group?: string;
  cmdb_ci?: string;
}
export interface UpdateIncidentInput {
  incident: string;
  fields?: Record<string, string>;
  work_notes?: string;
  comments?: string;
}

const str = (description: string, extra: Partial<{ enum: string[] }> = {}): JsonSchemaProperty => ({ type: 'string', description, ...extra });
const int = (description: string): JsonSchemaProperty => ({ type: 'integer', description, minimum: 1 });
const DISPLAY = str('Return display values: "true" (labels), "false" (raw values, default) or "all" (both)', { enum: ['true', 'false', 'all'] });

function stripHtml(html: unknown, max = 600): string {
  const text = String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Build the curated ServiceNow tools, bound to a client.
 * Read tools are always included. Write tools need `{ write: true }`.
 */
export function createServiceNowTools(client: ServiceNowClient, options: ServiceNowToolOptions = {}): AgentTool[] {
  const prefix = options.prefix ?? 'servicenow_';
  const maxRecords = Math.min(Math.max(options.maxRecords ?? 50, 1), 1000);
  const allowed = options.tables ? new Set(options.tables) : null;
  const clamp = (n: number | undefined, dflt: number) => Math.min(Math.max(Math.floor(Number(n) || dflt), 1), maxRecords);
  const checkTable = (table: string) => {
    validateTableName(table);
    if (allowed && !allowed.has(table)) {
      throw new ServiceNowError(`Table "${table}" is not in the allowed list for these tools`, 'TABLE_NOT_ALLOWED');
    }
  };
  const resolveIncident = async (ref: string): Promise<string> => {
    if (/^[0-9a-f]{32}$/i.test(ref)) return ref;
    const found = await client.queryRecords({ table: 'incident', query: `number=${ref}`, fields: 'sys_id', limit: 1 });
    if (!found.count) throw new ServiceNowError(`Incident not found: ${ref}`, 'NOT_FOUND');
    return String(found.records[0].sys_id);
  };

  const all: Array<AgentTool & { key: ServiceNowToolName }> = [
    {
      key: 'query_records',
      name: `${prefix}query_records`,
      description:
        'Query records from a ServiceNow table with an encoded query (for example "active=true^priority<=2"). ' +
        'Returns matching records and the total count. Ask for only the fields you need.',
      inputSchema: {
        type: 'object',
        properties: {
          table: str('Table name, for example incident, change_request, cmdb_ci_server'),
          query: str('Encoded query, for example active=true^assigned_toISEMPTY'),
          fields: str('Comma-separated field names, for example number,short_description,state'),
          limit: int(`Maximum records to return (default 10, at most ${maxRecords})`),
          order_by: str('Field to sort by. Prefix with - for descending, for example -sys_created_on'),
          display_value: DISPLAY,
        },
        required: ['table'],
        additionalProperties: false,
      },
      readOnly: true,
      execute: async (a: QueryRecordsInput) => {
        checkTable(a.table);
        if (a.query) validateQuery(a.query);
        const res = await client.queryRecords({
          table: a.table, query: a.query, fields: a.fields, limit: clamp(a.limit, 10), orderBy: a.order_by,
          displayValue: a.display_value,
        });
        return { count: res.count, total: res.total ?? null, records: res.records };
      },
    },
    {
      key: 'get_record',
      name: `${prefix}get_record`,
      description: 'Get one ServiceNow record by table and sys_id.',
      inputSchema: {
        type: 'object',
        properties: {
          table: str('Table name'),
          sys_id: str('32-character sys_id of the record'),
          fields: str('Comma-separated field names (default: all fields)'),
          display_value: DISPLAY,
        },
        required: ['table', 'sys_id'],
        additionalProperties: false,
      },
      readOnly: true,
      execute: async (a: GetRecordInput) => {
        checkTable(a.table);
        validateSysId(a.sys_id);
        return client.getRecord(a.table, a.sys_id, { fields: a.fields, displayValue: a.display_value });
      },
    },
    {
      key: 'aggregate',
      name: `${prefix}aggregate`,
      description:
        'Count or aggregate records in a ServiceNow table, optionally grouped. Use this instead of listing records ' +
        'when you only need numbers, for example open incidents by priority.',
      inputSchema: {
        type: 'object',
        properties: {
          table: str('Table name'),
          aggregate: str('COUNT (default), or AVG:field, SUM:field, MIN:field, MAX:field. Combine with commas.'),
          group_by: str('Field(s) to group by, comma-separated'),
          query: str('Encoded query to filter the records first'),
          having: str('Keep only groups that match, for example COUNT>5 or AVG:reassignment_count>=2'),
        },
        required: ['table'],
        additionalProperties: false,
      },
      readOnly: true,
      execute: async (a: AggregateInput) => {
        checkTable(a.table);
        if (a.query) validateQuery(a.query);
        return client.runAggregateQuery(a.table, a.group_by ?? '', a.aggregate || 'COUNT', a.query, a.having ? { having: a.having } : undefined);
      },
    },
    {
      key: 'search_knowledge',
      name: `${prefix}search_knowledge`,
      description: 'Search published ServiceNow knowledge articles by keywords. Returns article numbers, titles and a short text snippet.',
      inputSchema: {
        type: 'object',
        properties: {
          text: str('Keywords to search for'),
          limit: int(`Maximum articles (default 5, at most ${maxRecords})`),
          knowledge_base: str('Optional knowledge base sys_id to search in'),
        },
        required: ['text'],
        additionalProperties: false,
      },
      readOnly: true,
      execute: async (a: SearchKnowledgeInput) => {
        if (!a.text?.trim()) throw new ServiceNowError('text is required', 'INVALID_REQUEST');
        const term = a.text.replace(/\^/g, ' ').trim();
        let query = `workflow_state=published^123TEXTQUERY321=${term}`;
        if (a.knowledge_base) {
          validateSysId(a.knowledge_base);
          query += `^kb_knowledge_base=${a.knowledge_base}`;
        }
        const res = await client.queryRecords({
          table: 'kb_knowledge', query, limit: clamp(a.limit, 5),
          fields: 'sys_id,number,short_description,text,kb_knowledge_base,sys_updated_on', displayValue: 'true',
        });
        return {
          count: res.count,
          articles: res.records.map((r: ServiceNowRecord) => ({
            sys_id: r.sys_id, number: r.number, title: r.short_description,
            knowledge_base: r.kb_knowledge_base, updated: r.sys_updated_on, snippet: stripHtml(r.text),
          })),
        };
      },
    },
    {
      key: 'create_incident',
      name: `${prefix}create_incident`,
      description: 'Create a ServiceNow incident. Returns the new incident number and sys_id.',
      inputSchema: {
        type: 'object',
        properties: {
          short_description: str('One-line summary'),
          description: str('Full description'),
          caller_id: str('Caller: sys_user sys_id or user name'),
          urgency: str('1 high, 2 medium, 3 low', { enum: ['1', '2', '3'] }),
          impact: str('1 high, 2 medium, 3 low', { enum: ['1', '2', '3'] }),
          category: str('Category value, for example network or software'),
          assignment_group: str('Assignment group sys_id or name'),
          cmdb_ci: str('Configuration item sys_id or name'),
        },
        required: ['short_description'],
        additionalProperties: false,
      },
      readOnly: false,
      execute: async (a: CreateIncidentInput) => {
        if (!a.short_description?.trim()) throw new ServiceNowError('short_description is required', 'INVALID_REQUEST');
        const data: Record<string, string> = {};
        for (const [k, v] of Object.entries(a)) if (v !== undefined && v !== null && v !== '') data[k] = String(v);
        const rec = await client.createRecord('incident', data, { inputDisplayValue: true, fields: 'sys_id,number,short_description,state,priority' });
        return { sys_id: rec.sys_id, number: rec.number, short_description: rec.short_description, state: rec.state, priority: rec.priority };
      },
    },
    {
      key: 'update_incident',
      name: `${prefix}update_incident`,
      description:
        'Update a ServiceNow incident by number (INC0010001) or sys_id. Set fields, add a work note (internal) ' +
        'or a comment (visible to the caller).',
      inputSchema: {
        type: 'object',
        properties: {
          incident: str('Incident number or sys_id'),
          fields: { type: 'object', description: 'Field values to set, for example {"state":"2","assigned_to":"beth.anglin"}' },
          work_notes: str('Internal work note to add'),
          comments: str('Customer-visible comment to add'),
        },
        required: ['incident'],
        additionalProperties: false,
      },
      readOnly: false,
      execute: async (a: UpdateIncidentInput) => {
        const sysId = await resolveIncident(String(a.incident ?? '').trim());
        const data: Record<string, string> = {};
        for (const [k, v] of Object.entries(a.fields ?? {})) data[k] = String(v);
        if (a.work_notes) data.work_notes = a.work_notes;
        if (a.comments) data.comments = a.comments;
        if (!Object.keys(data).length) throw new ServiceNowError('Nothing to update: pass fields, work_notes or comments', 'INVALID_REQUEST');
        const rec = await client.updateRecord('incident', sysId, data, { inputDisplayValue: true, fields: 'sys_id,number,state,priority,assigned_to' });
        return { updated: true, ...rec };
      },
    },
  ];

  const include = options.include ? new Set(options.include) : null;
  const exclude = new Set(options.exclude ?? []);
  const picked = all
    .filter((t) => t.readOnly || options.write)
    .filter((t) => !include || include.has(t.key))
    .filter((t) => !exclude.has(t.key))
    .map(({ key: _key, ...tool }) => tool as AgentTool);
  return [...picked, ...(options.extraTools ?? [])];
}

/** Run a tool and turn the outcome into text plus an error flag (shared by the adapters). */
export async function runTool(tool: AgentTool, input: unknown): Promise<{ text: string; isError: boolean; result?: unknown }> {
  try {
    const result = await tool.execute((input ?? {}) as any);
    return { text: typeof result === 'string' ? result : JSON.stringify(result ?? null), isError: false, result };
  } catch (e) {
    const code = e instanceof ServiceNowError ? ` (${e.code})` : '';
    return { text: `Error${code}: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}

function hasOpenObject(schema: JsonSchemaProperty | JsonObjectSchema): boolean {
  if (schema.type === 'object') {
    if (!schema.properties) return true; // free-form object
    return Object.values(schema.properties).some(hasOpenObject);
  }
  if (schema.type === 'array') return hasOpenObject(schema.items);
  return false;
}

// ─── Anthropic Messages API ──────────────────────────────────────────────────

export interface AnthropicToolDefinition {
  name: string;
  description: string;
  input_schema: JsonObjectSchema;
  strict?: boolean;
  defer_loading?: boolean;
}

export interface AnthropicToolUseBlock { type?: 'tool_use'; id: string; name: string; input: unknown }
export interface AnthropicToolResultBlock { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }

/**
 * Tool definitions for `messages.create({ tools })`.
 * `strict: true` is set on tools whose schema allows it (tools with free-form objects are left non-strict).
 * `deferLoading: true` marks them for the tool search tool.
 */
export function toAnthropicTools(tools: AgentTool[], options: { strict?: boolean; deferLoading?: boolean } = {}): AnthropicToolDefinition[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    ...(options.strict && !hasOpenObject(t.inputSchema) ? { strict: true } : {}),
    ...(options.deferLoading ? { defer_loading: true } : {}),
  }));
}

/**
 * Run the tool_use blocks from a Messages API response and return the tool_result blocks to send
 * back in one user message. Unknown tools and failures come back with `is_error: true`.
 */
export async function runAnthropicToolUses(tools: AgentTool[], content: ReadonlyArray<{ type: string } & Partial<AnthropicToolUseBlock>>): Promise<AnthropicToolResultBlock[]> {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const uses = content.filter((b) => b.type === 'tool_use') as AnthropicToolUseBlock[];
  return Promise.all(uses.map(async (u) => {
    const tool = byName.get(u.name);
    if (!tool) return { type: 'tool_result' as const, tool_use_id: u.id, content: `Unknown tool: ${u.name}`, is_error: true };
    const out = await runTool(tool, u.input);
    return { type: 'tool_result' as const, tool_use_id: u.id, content: out.text, ...(out.isError ? { is_error: true } : {}) };
  }));
}

// ─── Claude Agent SDK ────────────────────────────────────────────────────────

/** The parts of zod the adapter uses (zod 3 or 4). */
export interface ZodLike {
  string(): any;
  number(): any;
  boolean(): any;
  enum(values: [string, ...string[]]): any;
  array(item: any): any;
  object(shape: Record<string, any>): any;
  record(key: any, value: any): any;
  unknown(): any;
}

/** Convert one of our JSON Schema properties to a zod schema. */
export function jsonSchemaToZod(z: ZodLike, prop: JsonSchemaProperty): any {
  let s: any;
  switch (prop.type) {
    case 'string': s = prop.enum?.length ? z.enum(prop.enum as [string, ...string[]]) : z.string(); break;
    case 'integer': s = z.number().int(); break;
    case 'number': s = z.number(); break;
    case 'boolean': s = z.boolean(); break;
    case 'array': s = z.array(jsonSchemaToZod(z, prop.items)); break;
    case 'object':
      s = prop.properties ? z.object(zodShape(z, { type: 'object', properties: prop.properties, required: prop.required ?? [], additionalProperties: false })) : z.record(z.string(), z.unknown());
      break;
    default: s = z.unknown();
  }
  return prop.description ? s.describe(prop.description) : s;
}

/** Convert an object schema to a zod raw shape (what Claude Agent SDK `tool()` takes). */
export function zodShape(z: ZodLike, schema: JsonObjectSchema): Record<string, any> {
  const required = new Set(schema.required);
  return Object.fromEntries(Object.entries(schema.properties).map(([k, p]) => {
    const s = jsonSchemaToZod(z, p);
    return [k, required.has(k) ? s : s.optional()];
  }));
}

export interface ClaudeAgentSdkHelpers {
  /** `tool` from @anthropic-ai/claude-agent-sdk */
  tool: (name: string, description: string, shape: any, handler: (args: any, extra: unknown) => Promise<any>, extras?: any) => any;
  /** `createSdkMcpServer` from @anthropic-ai/claude-agent-sdk */
  createSdkMcpServer: (options: { name: string; version?: string; tools?: any[] }) => any;
  /** `z` from zod */
  z: ZodLike;
}

/**
 * An in-process MCP server for the Claude Agent SDK, plus the `allowedTools` entries that
 * pre-approve the read tools. Write tools are left out of `allowedTools`, so they go through
 * your permission flow (canUseTool) unless you add them yourself.
 *
 * ```ts
 * const { mcpServers, allowedTools } = toClaudeAgentSdk(tools, { tool, createSdkMcpServer, z });
 * for await (const m of query({ prompt, options: { mcpServers, allowedTools } })) { ... }
 * ```
 */
export function toClaudeAgentSdk(tools: AgentTool[], helpers: ClaudeAgentSdkHelpers, options: { serverName?: string; version?: string } = {}) {
  const serverName = options.serverName ?? 'servicenow';
  const sdkTools = tools.map((t) => helpers.tool(
    t.name,
    t.description,
    zodShape(helpers.z, t.inputSchema),
    async (args: unknown) => {
      const out = await runTool(t, args);
      return { content: [{ type: 'text', text: out.text }], ...(out.isError ? { isError: true } : {}) };
    },
    { annotations: { readOnlyHint: t.readOnly, destructiveHint: !t.readOnly, openWorldHint: true } },
  ));
  const server = helpers.createSdkMcpServer({ name: serverName, version: options.version ?? '1.0.0', tools: sdkTools });
  const key = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
  return {
    serverName,
    server,
    /** The individual tool definitions, if you want to build your own server. */
    tools: sdkTools,
    mcpServers: { [serverName]: server } as Record<string, any>,
    allowedTools: tools.filter((t) => t.readOnly).map((t) => `mcp__${key}__${t.name}`),
    toolNames: tools.map((t) => `mcp__${key}__${t.name}`),
  };
}

// ─── OpenAI Agents SDK ───────────────────────────────────────────────────────

export interface OpenAIAgentsHelpers {
  /** `tool` from @openai/agents */
  tool: (options: any) => any;
}

/**
 * Function tools for the OpenAI Agents SDK. Write tools get `needsApproval: true` unless
 * you pass `{ approveWrites: false }`.
 */
export function toOpenAIAgentsTools(tools: AgentTool[], helpers: OpenAIAgentsHelpers, options: { approveWrites?: boolean } = {}): any[] {
  const approveWrites = options.approveWrites ?? true;
  return tools.map((t) => helpers.tool({
    name: t.name,
    description: t.description,
    // Non-strict JSON Schema: OpenAI requires additionalProperties: true in this mode.
    parameters: { ...t.inputSchema, additionalProperties: true },
    strict: false,
    needsApproval: !t.readOnly && approveWrites,
    execute: async (input: unknown) => {
      const args = typeof input === 'string' ? safeJson(input) : input;
      const out = await runTool(t, args);
      return out.text;
    },
  }));
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return {}; }
}

// ─── Vercel AI SDK ───────────────────────────────────────────────────────────

export interface AiSdkHelpers {
  /** `tool` from "ai" */
  tool: (options: any) => any;
  /** `jsonSchema` from "ai" */
  jsonSchema: (schema: any) => any;
}

/**
 * A ToolSet for the Vercel AI SDK (v5 and later): pass it as `tools` to generateText or streamText.
 * Set `approveWrites: true` to mark write tools with `needsApproval` (AI SDK 6 and later).
 */
export function toAiSdkTools(tools: AgentTool[], helpers: AiSdkHelpers, options: { approveWrites?: boolean } = {}): Record<string, any> {
  return Object.fromEntries(tools.map((t) => [t.name, helpers.tool({
    description: t.description,
    inputSchema: helpers.jsonSchema(t.inputSchema),
    ...(options.approveWrites && !t.readOnly ? { needsApproval: true } : {}),
    execute: async (input: unknown) => {
      const out = await runTool(t, input);
      if (out.isError) throw new Error(out.text);
      return out.result;
    },
  })]));
}

// ─── Hosted gateway as a remote MCP server ───────────────────────────────────

export interface GatewayMcpOptions {
  /** Gateway MCP endpoint, for example https://<your-gateway>/mcp or https://<your-gateway>/c/<customer>/<instance>/mcp. */
  url: string;
  /** OAuth access token for the user (sent as Authorization: Bearer). */
  token?: string;
  /** NowAIKit endpoint key (sent as x-nowaikit-key). */
  key?: string;
  /** Extra headers, for example x-nowaikit-persona. */
  headers?: Record<string, string>;
  /** Server name or label used in each framework. Default "nowaikit". */
  name?: string;
  /** Only expose these gateway tools (where the framework supports an allowlist). */
  allowedTools?: string[];
  /** Ask before every tool call where the framework supports it. Default false. */
  requireApproval?: boolean;
}

/** Current Messages API beta header for the MCP connector. */
export const ANTHROPIC_MCP_CONNECTOR_BETA = 'mcp-client-2026-09-15';

/**
 * The hosted NowAIKit gateway as a remote MCP server, in the shape each framework expects.
 * This gives an agent the whole NowAIKit tool catalog without running anything locally.
 *
 * - `anthropic`: spread into `client.beta.messages.create({ ...cfg.anthropic, model, messages })`.
 *   The MCP connector only sends a bearer token, so `token` (or else `key`) goes in `authorization_token`.
 * - `claudeAgentSdk`: `query({ prompt, options: { ...cfg.claudeAgentSdk } })`.
 * - `openaiResponses`: one entry for `tools` in the Responses API.
 * - `openaiAgents.hosted`: options for `hostedMcpTool()`. `openaiAgents.streamableHttp`: options for `new MCPServerStreamableHttp()`.
 * - `aiSdk`: options for `createMCPClient()` from @ai-sdk/mcp.
 * - `googleAdk`: connection params for `McpToolset` with `StreamableHTTPConnectionParams`.
 */
export function gatewayMcpConfig(options: GatewayMcpOptions) {
  if (!/^https:\/\//i.test(options.url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(options.url)) {
    throw new ServiceNowError('Gateway url must use https (http is allowed for localhost only)', 'VALIDATION_ERROR');
  }
  const name = options.name ?? 'nowaikit';
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key) headers['x-nowaikit-key'] = options.key;
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const bearer = options.token ?? options.key;
  const allow = options.allowedTools?.length ? options.allowedTools : undefined;
  const key = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const nonAuthHeaders = Object.fromEntries(Object.entries(headers).filter(([h]) => h !== 'Authorization'));
  const hostedBase = {
    serverLabel: name,
    serverUrl: options.url,
    ...(options.token ? { authorization: options.token } : {}),
    ...(Object.keys(nonAuthHeaders).length ? { headers: nonAuthHeaders } : {}),
    ...(allow ? { allowedTools: allow } : {}),
  };

  return {
    url: options.url,
    headers,
    anthropic: {
      betas: [ANTHROPIC_MCP_CONNECTOR_BETA],
      mcp_servers: [{ type: 'url' as const, url: options.url, name, ...(bearer ? { authorization_token: bearer } : {}) }],
      tools: [{
        type: 'mcp_toolset' as const,
        mcp_server_name: name,
        ...(allow
          ? { default_config: { enabled: false }, configs: Object.fromEntries(allow.map((t) => [t, { enabled: true }])) }
          : {}),
      }],
    },
    claudeAgentSdk: {
      mcpServers: { [name]: { type: 'http' as const, url: options.url, headers } },
      allowedTools: options.requireApproval ? [] : (allow ? allow.map((t) => `mcp__${key}__${t}`) : [`mcp__${key}__*`]),
    },
    openaiResponses: {
      type: 'mcp' as const,
      server_label: name,
      server_url: options.url,
      ...(options.token ? { authorization: options.token } : {}),
      ...(Object.keys(nonAuthHeaders).length ? { headers: nonAuthHeaders } : {}),
      require_approval: options.requireApproval ? 'always' : 'never',
      ...(allow ? { allowed_tools: allow } : {}),
    },
    openaiAgents: {
      // Two branches so the literal requireApproval type matches hostedMcpTool's overloads.
      hosted: options.requireApproval
        ? { ...hostedBase, requireApproval: 'always' as const }
        : { ...hostedBase, requireApproval: 'never' as const },
      streamableHttp: { name, url: options.url, requestInit: { headers } },
    },
    aiSdk: { transport: { type: 'http' as const, url: options.url, headers } },
    googleAdk: { url: options.url, headers },
  };
}
