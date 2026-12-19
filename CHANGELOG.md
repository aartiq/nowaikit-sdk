# Changelog

## [2.3.0] - 2026-12-XX

Agent framework tools, record history, Table API options and the CI/CD helpers, plus fixes for features that never worked against a real instance.

### Added
- `nowaikit-sdk/agents`: `createServiceNowTools` gives a small, typed set of ServiceNow tools (query records, get record, aggregate, search knowledge, and with `write: true` create and update incident). Adapters hand them to the Claude Agent SDK, the Anthropic Messages API, the OpenAI Agents SDK and the Vercel AI SDK. `defineTool` adds your own. The SDK still has no runtime dependencies: you pass in the framework's own helpers.
- `gatewayMcpConfig` returns the hosted NowAIKit gateway as a remote MCP server config for Anthropic's MCP connector, the Claude Agent SDK, OpenAI (Responses API and Agents SDK), the Vercel AI SDK and Google ADK.
- `nowaikit-sdk/platform`: run ATF suites and wait for the counts (`runAtfSuiteAndWait`), run Instance Scans (`runInstanceScan`, full, point, suite, combo, scoped app and update set) and read results and findings. All through the CI/CD API.
- Table API: `displayValue` (true, false or 'all'), `view`, `noCount`, `queryNoDomain` and `excludeReferenceLink` on reads, `inputDisplayValue` on writes, and `total` from the `X-Total-Count` header. `fieldValue` and `fieldDisplayValue` read either record shape.
- Paging for big tables: `queryPage` returns the next offset or cursor, and `iterateRecords` and `getAllRecords` take `{ pageSize, mode: 'keyset', signal }`. Keyset mode pages by sys_id.
- `NowAssistClient.getSkill` and `NowAssistClient.aiSearch`.
- `getRecordHistory(table, sysIdOrNumber, opts)` reads the audit trail of one record: who changed which field, when, and the old and new values, newest first, with field, user and date filters and paging. The first page also carries work notes and comments. It's read-only, and every value that goes into the query is checked first.

### Changed
- `executeScript` now runs scripts the way the NowAIKit MCP server does: through a Scripted REST API you configure with `scriptExecEndpoint`, or as a one-time scheduled job that reports its result and removes itself. The old version posted to a table that doesn't exist. The result now has `ok`, `result` and `error` (`output` is kept).
- `NowAssistClient` reads skills from `sn_nowassist_skill_config` and runs them through `sn_one_extend.OneExtendUtil.execute()`. The `/api/now/now_assist/*` endpoints it used don't exist. `listSkills` now returns `{ count, skills }`. `createConversation` and `sendMessage` throw `NOT_SUPPORTED`, since ServiceNow has no REST API for them.
- Batch API calls now match what ServiceNow accepts: a `batch_request_id`, headers as a name/value array and Base64 bodies. Response bodies are decoded, results keep request order, and requests ServiceNow didn't run are reported.
- Writes are never sent twice. A POST, PATCH, PUT or DELETE that times out, loses its connection or gets an error response is reported once and not retried, so a slow instance can't end up with duplicate records. A write that timed out keeps its usual code (`CREATE_FAILED`, `UPDATE_FAILED`, `DELETE_FAILED`) and adds `unconfirmed: true`, because it may still have been committed. `isUnconfirmedWrite(err)` checks for it. Reads are retried as before, and any request is sent again after a 429 or 503, waiting for `Retry-After` when the instance sends one.

## [2.2.0] - 2026-11-19

Helpers for the NowAIKit 5.0 surfaces.

### Added
- `nowaikit-sdk/action-fabric`: list ServiceNow MCP servers from the MCP Server Console registry, a zero-dependency MCP client for `/sncapps/mcp-server/mcp/<name>` over Streamable HTTP (`ServiceNowMcpClient`, `listServiceNowMcpTools`, `callServiceNowMcpTool`), and ServiceNow AI agents over A2A v0.3 (`listAiAgents`, `getAgentCard`, `sendAgentMessage`, `getAgentTask`). Output modes for `message/send` come from the agent card.
- `nowaikit-sdk/catalog-form`: `getCatalogForm` returns the normalised form model NowAIKit's interactive catalog form uses (fields, choices, references, defaults, UI policies), `missingMandatoryFields` checks values, and `submitCatalogForm` orders the item.
- `nowaikit-sdk/jobs`: `waitForJob` and `callToolAndWait` follow NowAIKit background jobs through the `get_job` tool. They accept parsed output or raw MCP `CallToolResult` values.
- README for the package.

## [2.0.0] — 2026-04-25

### Added
- A2A (Agent-to-Agent) protocol client
- SSE streaming support for long-running operations
- OAuth 2.1 + PKCE authentication flow
- Table schema caching with configurable TTL
- Now Assist API client (skill execution, conversations)
- Fluent/now-sdk TypeScript type definitions
- Comprehensive test suite with vitest

### Changed
- Bumped to v2.0.0 (new exports, new auth method)
