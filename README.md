# nowaikit-sdk

A small TypeScript client for the ServiceNow REST API. No runtime dependencies, native `fetch`, Node 20 or later.

It's part of [NowAIKit](https://nowaikit.com) and follows the same ServiceNow conventions as the NowAIKit MCP server, so the two behave alike. Use it in your own scripts and services, or hand it to an agent framework with `nowaikit-sdk/agents`.

```bash
npm install nowaikit-sdk
```

## Quick start

```ts
import { ServiceNowClient } from 'nowaikit-sdk';

const sn = new ServiceNowClient({
  instanceUrl: 'https://dev12345.service-now.com',
  authMethod: 'basic',
  basic: { username: process.env.SN_USER!, password: process.env.SN_PASS! },
});

const { records, total } = await sn.queryRecords({ table: 'incident', query: 'active=true', limit: 5, orderBy: '-sys_created_on' });
```

OAuth (password, client credentials, refresh token, JWT bearer), per-user bearer tokens and impersonation are configured on the same constructor. `InstanceManager` reads `~/.config/nowaikit/instances.json`, so a script can reuse instances set up with `nowaikit setup`.

## Modules

| Import | What it gives you |
| --- | --- |
| `nowaikit-sdk` | `ServiceNowClient`, `InstanceManager`, errors, validation helpers, batch helpers, and everything below |
| `nowaikit-sdk/agents` | ServiceNow tools for the Claude Agent SDK, Anthropic API, OpenAI Agents SDK and Vercel AI SDK, plus the hosted NowAIKit connector as a remote MCP server (new in 2.3.0) |
| `nowaikit-sdk/platform` | ATF suite runs and Instance Scan through the CI/CD API (new in 2.3.0) |
| `nowaikit-sdk/action-fabric` | ServiceNow MCP servers and AI agents over A2A (new in 2.2.0) |
| `nowaikit-sdk/catalog-form` | Catalog item form model and ordering (new in 2.2.0) |
| `nowaikit-sdk/jobs` | Polling for NowAIKit background jobs (new in 2.2.0) |
| `nowaikit-sdk/a2a` | Generic A2A client for agents outside ServiceNow |
| `nowaikit-sdk/now-assist` | Now Assist skills and AI Search |
| `nowaikit-sdk/streaming` | Server-sent events reader |
| `nowaikit-sdk/oauth-pkce` | OAuth 2.1 authorization code with PKCE |
| `nowaikit-sdk/cache` | Table schema cache with a TTL |
| `nowaikit-sdk/mcp` | Core SDK operations as plain tool descriptors for any MCP host |
| `nowaikit-sdk/fluent-types` | Types for ServiceNow SDK (Fluent) projects |

## Table API

`queryRecords` returns the records plus `total`, read from the `X-Total-Count` header. Options map to the Table API parameters:

```ts
import { fieldValue, fieldDisplayValue } from 'nowaikit-sdk';

const res = await sn.queryRecords({
  table: 'incident',
  query: 'active=true',
  fields: 'number,state,caller_id',
  displayValue: 'all',      // true, false (default) or 'all'
  view: 'mobile',           // optional UI view
  noCount: false,           // true skips the count on big tables (total is then undefined)
});
console.log(res.total, fieldValue(res.records[0], 'state'), fieldDisplayValue(res.records[0], 'state'));
```

`getRecord(table, sysId, { fields, displayValue })` takes the same read options (a plain field list still works). `createRecord` and `updateRecord` take write options, for example `{ inputDisplayValue: true }` to send a user name instead of a sys_id for a reference field.

For big tables, page explicitly with `queryPage` or let `iterateRecords` do it:

```ts
// Keyset paging orders by sys_id and continues after the last one. It stays fast deep into a
// table and doesn't skip or repeat rows when records change while you read.
for await (const ci of sn.iterateRecords({ table: 'cmdb_ci', fields: 'name' }, { mode: 'keyset', pageSize: 1000 })) {
  // ...
}

let page = await sn.queryPage({ table: 'incident', limit: 500 }); // offset mode keeps your orderBy
while (page.hasMore) page = await sn.queryPage({ table: 'incident', limit: 500, offset: page.nextOffset });
```

`iterateRecords` also takes an `AbortSignal` (`{ signal }`). The second argument can still be a plain page size, as in 2.2.

### Record history

`getRecordHistory(table, sysIdOrNumber, opts)` reads the audit log (`sys_audit`) for one record: who changed which field, when, and the old and new values, newest first. The first page also carries work notes and comments. It's read-only and needs read access to `sys_audit` (admin and auditor roles usually have it).

```ts
const h = await sn.getRecordHistory('incident', 'INC0010062', { field: 'priority', since: '2026-12-01', limit: 50 });
for (const c of h.changes) console.log(c.when, c.user, c.field, c.oldValue, '->', c.newValue);
if (h.nextOffset !== undefined) { /* call again with { offset: h.nextOffset } */ }
```

### Counts and averages

```ts
// Groups with more than 5 active incidents. AVG:field, SUM:field, MIN:field and MAX:field work too.
await sn.runAggregateQuery('incident', 'assignment_group', 'COUNT', 'active=true', { having: 'COUNT>5' });
```

## Batch API

`batch()` sends up to 50 calls in one request and splits larger sets for you. Pass bodies as objects; the SDK sets `batch_request_id`, sends headers as a name/value array and Base64-encodes bodies, which ServiceNow requires. Response bodies come back decoded and parsed, in the order you sent them.

```ts
const [users, created] = await sn.batch([
  { method: 'GET', url: '/api/now/table/sys_user?sysparm_limit=1' },
  { method: 'POST', url: '/api/now/table/incident', body: { short_description: 'Printer offline' } },
]);
console.log(created.status_code, created.body);
```

## Server-side scripts

ServiceNow has no REST endpoint for background scripts, so `executeScript` works the way the NowAIKit MCP server does. By default it creates a one-time scheduled job that runs the script, leaves the result in a temporary user preference and deletes itself; the SDK reads the result and removes the preference. Nothing is added to your update set. That needs admin rights in practice, runs in the global scope and usually takes 10 to 60 seconds. If you have installed a Scripted REST API for scripts, set `scriptExecEndpoint` (or `SCRIPT_EXEC_ENDPOINT`) and the SDK posts to it instead.

```ts
const run = await sn.executeScript("var ga = new GlideAggregate('incident'); ga.addAggregate('COUNT'); ga.query(); ga.next(); return ga.getAggregate('COUNT');");
if (run.ok) console.log(run.result); else console.error(run.error);
```

## Now Assist

`NowAssistClient` lists skills from `sn_nowassist_skill_config` and runs them through `sn_one_extend.OneExtendUtil.execute()`, since ServiceNow has no REST API for running a skill. Running one uses `executeScript`, so the same rights apply. `aiSearch` uses the AI Search Assist API.

```ts
import { NowAssistClient } from 'nowaikit-sdk/now-assist';

const na = new NowAssistClient(sn);
const { skills } = await na.listSkills(true);
const run = await na.executeSkill(skills[0].sys_id as string, { text: 'Summarise this' });
console.log(run.status, run.error ?? run.result);

const hits = await na.aiSearch('reset my password', { limit: 5 });
```

To talk to a ServiceNow AI agent, use `sendAgentMessage` from `nowaikit-sdk/action-fabric`.

## Agent frameworks

`createServiceNowTools` gives you a small, typed set of tools bound to a client: query records, get a record, aggregate and search knowledge, plus create and update incident when you pass `write: true`. Adapters turn them into tools for each framework. Nothing from those frameworks is bundled: you pass in their own helpers, so the SDK stays dependency-free.

```ts
import { createServiceNowTools, toClaudeAgentSdk, toOpenAIAgentsTools, toAiSdkTools, toAnthropicTools, runAnthropicToolUses } from 'nowaikit-sdk/agents';

const tools = createServiceNowTools(sn, { write: true, tables: ['incident', 'kb_knowledge', 'cmdb_ci'] });
```

Claude Agent SDK:

```ts
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const { mcpServers, allowedTools } = toClaudeAgentSdk(tools, { tool, createSdkMcpServer, z });
for await (const m of query({ prompt: 'How many P1 incidents are open?', options: { mcpServers, allowedTools } })) {
  if (m.type === 'result' && m.subtype === 'success') console.log(m.result);
}
```

`allowedTools` pre-approves the read tools only. Write tools go through your permission flow unless you add them.

OpenAI Agents SDK (write tools ask for approval by default):

```ts
import { Agent, run, tool } from '@openai/agents';

const agent = new Agent({ name: 'Service desk', instructions: 'Help with ServiceNow incidents.', tools: toOpenAIAgentsTools(tools, { tool }) });
```

Vercel AI SDK:

```ts
import { generateText, tool, jsonSchema } from 'ai';

const { text } = await generateText({ model, prompt: 'Find knowledge on VPN errors', tools: toAiSdkTools(tools, { tool, jsonSchema }) });
```

Anthropic Messages API, if you run the loop yourself:

```ts
const msg = await anthropic.messages.create({ model: 'claude-opus-5-6', max_tokens: 16000, tools: toAnthropicTools(tools, { strict: true }), messages });
const results = await runAnthropicToolUses(tools, msg.content); // send back as one user message
```

Add your own tools with `defineTool({ name, description, properties, required, readOnly, execute })` and pass them as `extraTools`.

### The hosted connector as a remote MCP server

For the full NowAIKit tool catalog without running anything locally, point the framework at the hosted NowAIKit connector. `gatewayMcpConfig` returns the config in each framework's shape:

```ts
import { gatewayMcpConfig } from 'nowaikit-sdk/agents';

const gw = gatewayMcpConfig({ url: 'https://mcp.nowaikit.com/mcp', token: userAccessToken });

await anthropic.beta.messages.create({ ...gw.anthropic, model: 'claude-opus-5-6', max_tokens: 16000, messages });
query({ prompt, options: { ...gw.claudeAgentSdk } });                 // Claude Agent SDK
await openai.responses.create({ model, input, tools: [gw.openaiResponses] });
new Agent({ name: 'sn', tools: [hostedMcpTool(gw.openaiAgents.hosted)] }); // OpenAI Agents SDK
const mcp = await createMCPClient(gw.aiSdk);                            // @ai-sdk/mcp
```

Pass `token` for a user's OAuth access token or `key` for a NowAIKit endpoint key. `allowedTools` limits the tools where the framework supports it, and `requireApproval: true` asks before each call.

## ATF and Instance Scan

```ts
import { runAtfSuiteAndWait, runInstanceScan, listScanFindings } from 'nowaikit-sdk/platform';

const atf = await runAtfSuiteAndWait(sn, 'Smoke tests', { timeoutMs: 15 * 60_000 });
console.log(atf.status, atf.passed, atf.failed);

const scan = await runInstanceScan(sn, { scanType: 'point', targetTable: 'sys_script', targetSysId: ruleSysId });
console.log(scan.result?.finding_count, scan.result?.scores);
if (scan.result) console.log((await listScanFindings(sn, scan.result.sys_id, { category: 'security' })).findings);
```

Scan types are `full`, `point`, `suite` (re-runs a suite's saved instance-wide scan), `combo`, `scoped_apps` and `update_sets`. Both helpers use the CI/CD API, which needs the `sn_cicd.sys_ci_automation` or admin role. `waitForCicdProgress` and `cancelCicdProgress` work for any CI/CD job. If the wait times out, the result has `timedOut: true` and the job keeps running in ServiceNow.

## ServiceNow MCP servers and AI agents (Action Fabric)

ServiceNow can publish its own MCP servers (MCP Server Console) and expose AI agents to outside callers over A2A. These helpers talk to both.

The MCP and A2A endpoints only accept a JWT access token from an OAuth authorization code sign-in (the OAuth app must use the JWT token format, and A2A also needs the `a2aauthscope` scope). Reading the registry and fetching agent cards works with whatever auth the client already has.

```ts
import {
  listMcpServers, ServiceNowMcpClient, callServiceNowMcpTool,
  listAiAgents, getAgentCard, sendAgentMessage,
} from 'nowaikit-sdk/action-fabric';

// Registry (sn_mcp_server_registry), with attached tool definitions
const servers = await listMcpServers(sn, { status: 'active' });

// Live MCP over Streamable HTTP: /sncapps/mcp-server/mcp/<name>
const mcp = new ServiceNowMcpClient({ instanceUrl: sn.getBaseUrl(), server: 'sn_mcp_server.default', bearerToken: jwt });
const tools = await mcp.listTools();
const result = await mcp.callTool('look_up_incident_records', { query: 'active=true' });
await mcp.close();

// Or in one call
await callServiceNowMcpTool({ instanceUrl: sn.getBaseUrl(), server: 'sn_mcp_server_default', bearerToken: jwt }, 'incident_summarization', { number: 'INC0010001' });

// AI agents
const agents = await listAiAgents(sn, { exposedOnly: true });
const card = await getAgentCard(sn, agents[0].sys_id);
const reply = await sendAgentMessage(sn, agents[0].sys_id, 'Why is INC0010001 still open?', { bearerToken: jwt });
console.log(reply.state, reply.reply);
// Continue the conversation with { contextId: reply.contextId }, or answer a question with { taskId: reply.taskId }
```

`sendAgentMessage` sends an A2A v0.3 `message/send` to `/api/sn_aia/a2a/v2/agent/id/{id}`. ServiceNow checks `acceptedOutputModes` against the agent card, so the helper reads them from the card unless you pass your own. `getAgentTask` reads a task the agent is still working on.

Errors carry a `code` you can act on: `AUTH_JWT_REQUIRED` and `AUTH_OAUTH_REQUIRED` for the wrong kind of token, `AUTH_SCOPE_REQUIRED` when `a2aauthscope` is missing, `A2A_ASYNC_MODE` when the instance is set to asynchronous external calls, and `NOT_EXPOSED` when the agent is not open to A2A.

## Errors and retries

Every method throws a `ServiceNowError` with a `code`: `AUTHENTICATION_FAILED`, `INSUFFICIENT_PRIVILEGES`, `NOT_FOUND`, `INVALID_REQUEST`, `RATE_LIMITED`, `API_ERROR`, a network code such as `ECONNRESET` or `NETWORK_ERROR`, or the method's own code (`CREATE_FAILED`, `UPDATE_FAILED`, `DELETE_FAILED`, `QUERY_FAILED`).

Reads are retried up to `maxRetries` times. Writes (POST, PATCH, PUT, DELETE) are sent once: a timeout, a dropped connection or an error response is reported and never replayed, so a slow instance can't leave you with duplicate records. The one exception is a 429 or 503, where ServiceNow did not process the request. Those are sent again for any method, after the `Retry-After` the instance asks for.

A write that times out is a special case, because ServiceNow may still have committed it. The error keeps its usual code and also has `unconfirmed: true`. Check the record before you try again.

```ts
import { isUnconfirmedWrite } from 'nowaikit-sdk';

try {
  await sn.createRecord('incident', { short_description: 'VPN down' });
} catch (err) {
  if (isUnconfirmedWrite(err)) {
    // No answer in time. Look the record up before creating it again.
  } else {
    throw err;
  }
}
```

## Catalog forms

`getCatalogForm` loads a catalog item through the Service Catalog API and returns a small form model: fields with kinds (`text`, `select`, `reference`, `checkbox`, `container` and so on), choices, reference tables and usable reference qualifiers, defaults, and the item's UI policies with `IO:<sys_id>` references turned into variable names. It is the same model NowAIKit's interactive catalog form uses inside Claude, ChatGPT and other MCP Apps hosts, so you can build your own form on top of it.

```ts
import { getCatalogForm, submitCatalogForm, missingMandatoryFields } from 'nowaikit-sdk/catalog-form';

const form = await getCatalogForm(sn, itemSysId);
for (const f of form.fields) console.log(f.kind, f.name, f.mandatory ? '(required)' : '');

const values = { requested_for: userSysId, justification: 'New starter' };
console.log(missingMandatoryFields(form, values)); // [] when ready

const order = await submitCatalogForm(sn, itemSysId, values, { quantity: 1, form });
console.log(order.requestNumber, order.requestUrl);
```

Variable types the model cannot represent come back as `kind: 'unsupported'` with a `typeLabel`. Client scripts and scripted UI policies only run in ServiceNow; `form.notes` says when an item has them. The normalisers (`normalizeCatalogVariables`, `normalizeCatalogPolicies`, `catalogVariableIdMap`, `flattenFields`) are exported too, if you already have the catalog API response.

## Background jobs

Long-running NowAIKit tools (ATF runs, discovery, transform maps, fluent builds and others) hand back a job when called with `async: true`, or when they run past about 20 seconds. The job is polled with the `get_job` tool. These helpers work with any MCP client: give them a function that calls a NowAIKit tool.

```ts
import { waitForJob, callToolAndWait, isJobHandle, parseToolOutput } from 'nowaikit-sdk/jobs';

const callTool = (name: string, args: Record<string, unknown>) => mcpClient.callTool({ name, arguments: args });

// Start and wait in one step; returns the tool's final result
const result = await callToolAndWait(callTool, 'run_atf_suite', { suite: 'Smoke tests' }, { async: true, timeoutMs: 15 * 60_000 });

// Or follow a job you already have
const first = await callTool('run_discovery_scan', { schedule: 'Nightly' });
if (isJobHandle(first)) {
  const job = await waitForJob(callTool, parseToolOutput(first).job_id, { onProgress: (j) => console.log(j.progress?.message) });
}
```

`waitForJob` asks `get_job` to hold each poll open for up to 20 seconds (`waitSeconds`), so it does not hammer the server. On timeout it throws `JOB_TIMEOUT` and the job keeps running; failed and cancelled jobs come back with `status` set accordingly, and `callToolAndWait` turns them into errors.

## Development

```bash
npm install
npm run build
npm test
```

## License

MIT
