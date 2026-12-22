// @nowaikit/sdk — Lightweight ServiceNow REST API client
// Zero MCP dependency. TypeScript-first. Native fetch.

export { ServiceNowClient, havingClause } from './client.js';
export { InstanceManager } from './instances.js';
export type { InstanceEntry } from './instances.js';
export { ServiceNowError, UnconfirmedWriteError, isUnconfirmedWrite } from './errors.js';
export { validateTableName, validateSysId, validateQuery, sanitizeUrlParam, fieldValue, fieldDisplayValue } from './helpers.js';
export { buildBatchPayload, parseBatchResponse, BATCH_MAX_REQUESTS } from './batch.js';

// v2.0.0 modules
export { A2AClient } from './a2a.js';
export type { A2AClientConfig, A2AMessage, A2AAgentCard, A2ATask, A2APart } from './a2a.js';
export { streamSSE } from './streaming.js';
export type { SSEEvent } from './streaming.js';
export { generateCodeVerifier, generateCodeChallenge, buildAuthorizationUrl, exchangeCodeForTokens } from './oauth-pkce.js';
export { SchemaCache } from './cache.js';
export { NowAssistClient } from './now-assist.js';
export type { NowAssistSkillList, NowAssistSkillRun, AiSearchResult } from './now-assist.js';
export type { NowConfig, FluentComponent, UxAppRoute, FluentDataBroker } from './fluent-types.js';

// v2.2.0 modules (NowAIKit 5.0 surfaces)
export {
  listMcpServers, mcpEndpointName, mcpServerUrl, isJwt, ServiceNowMcpClient, listServiceNowMcpTools,
  callServiceNowMcpTool, listAiAgents, getAgentCard, sendAgentMessage, getAgentTask, a2aReplyText,
  SN_MCP_PROTOCOL_VERSION,
} from './action-fabric.js';
export type {
  SnMcpServer, SnMcpServerTool, ListMcpServersOptions, McpToolInfo, McpCallToolResult, ServiceNowMcpClientConfig,
  SnAgentSummary, SnAgentCard, A2AV3Part, A2AV3Message, A2AV3Task, SendAgentMessageOptions, SendAgentMessageResult,
} from './action-fabric.js';
export {
  getCatalogForm, submitCatalogForm, missingMandatoryFields, normalizeCatalogVariable, normalizeCatalogVariables,
  normalizeCatalogPolicies, catalogVariableIdMap, flattenFields,
} from './catalog-form.js';
export type {
  CatalogForm, SubmitCatalogFormResult, FormField, FormChoice, FieldKind, FormPolicy, PolicyCondition, PolicyAction,
  CatalogFormContext,
} from './catalog-form.js';
export { waitForJob, callToolAndWait, isJobHandle, isTerminalJobStatus, parseToolOutput } from './jobs.js';
export type { JobView, JobStatus, ToolCaller, WaitForJobOptions } from './jobs.js';

// v2.3.0: agent framework tools and the hosted gateway as a remote MCP server
export {
  createServiceNowTools, defineTool, runTool, toAnthropicTools, runAnthropicToolUses, toClaudeAgentSdk,
  toOpenAIAgentsTools, toAiSdkTools, gatewayMcpConfig, jsonSchemaToZod, zodShape, ANTHROPIC_MCP_CONNECTOR_BETA,
} from './agents.js';
export type {
  AgentTool, JsonObjectSchema, JsonSchemaProperty, ServiceNowToolName, ServiceNowToolOptions, AnthropicToolDefinition,
  AnthropicToolUseBlock, AnthropicToolResultBlock, ClaudeAgentSdkHelpers, OpenAIAgentsHelpers, AiSdkHelpers, ZodLike,
  GatewayMcpOptions, QueryRecordsInput, GetRecordInput, AggregateInput, SearchKnowledgeInput, CreateIncidentInput,
  UpdateIncidentInput,
} from './agents.js';

// v2.3.0: ATF and Instance Scan through the CI/CD API
export {
  getCicdProgress, cancelCicdProgress, waitForCicdProgress, isFinalCicdStatus, runAtfSuite, getAtfSuiteResults,
  runAtfSuiteAndWait, startInstanceScan, getScanResult, waitForInstanceScan, runInstanceScan, listScanFindings,
} from './platform.js';
export type {
  CicdStatus, CicdProgress, WaitOptions, AtfRunOptions, AtfRunStart, AtfSuiteSummary, ScanType, ScanSpec, ScanStart,
  ScanResult, ScanOutcome, ScanFinding,
} from './platform.js';

// Re-export all types
export type {
  // Core
  AuthMode,
  ServiceNowConfig,
  OAuthGrantType,
  RequestHooks,
  ExecuteScriptOptions,
  ScriptExecResult,
  QueryRecordsParams,
  QueryRecordsResponse,
  DisplayValueMode,
  TableReadOptions,
  TableWriteOptions,
  PagingMode,
  QueryPageParams,
  RecordPage,
  IterateRecordsOptions,
  ServiceNowRecord,
  ServiceNowReference,
  OAuthTokenResponse,
  ServiceNowApiResponse,
  ServiceNowApiError,
  // Schema / attachments / import sets / instance
  DictionaryColumn,
  TableDictionary,
  AttachmentMeta,
  ImportSetResult,
  InstanceStats,
  RecordHistory,
  RecordHistoryChange,
  RecordHistoryOptions,
  RecordJournalEntry,
  // Batch
  BatchRequestItem,
  BatchResponseItem,
  BatchResponse,
  BatchHeader,
  BatchRestRequest,
  // Platform
  GetRecordParams,
  GetUserParams,
  GetGroupParams,
  // CMDB
  SearchCmdbCiParams,
  GetCmdbCiParams,
  ListRelationshipsParams,
  CreateCmdbCiParams,
  UpdateCmdbCiParams,
  AddCiRelationshipParams,
  // ITOM
  ListDiscoverySchedulesParams,
  ListMidServersParams,
  ListActiveEventsParams,
  ServiceMappingSummaryParams,
  CreateEventParams,
  UpdateEventParams,
  ResolveEventParams,
  // Incident
  CreateIncidentParams,
  GetIncidentParams,
  UpdateIncidentParams,
  ResolveIncidentParams,
  CloseIncidentParams,
  AddWorkNoteParams,
  AddCommentParams,
  // Problem
  CreateProblemParams,
  GetProblemParams,
  UpdateProblemParams,
  ResolveProblemParams,
  // Change
  CreateChangeRequestParams,
  GetChangeRequestParams,
  UpdateChangeRequestParams,
  ListChangeRequestsParams,
  SubmitChangeForApprovalParams,
  CloseChangeRequestParams,
  // Task
  GetTaskParams,
  UpdateTaskParams,
  ListMyTasksParams,
  CompleteTaskParams,
  // Knowledge
  ListKnowledgeBasesParams,
  SearchKnowledgeParams,
  GetKnowledgeArticleParams,
  CreateKnowledgeArticleParams,
  UpdateKnowledgeArticleParams,
  PublishKnowledgeArticleParams,
  // Catalog
  ListCatalogItemsParams,
  SearchCatalogParams,
  GetCatalogItemParams,
  OrderCatalogItemParams,
  // Approval
  GetMyApprovalsParams,
  ListApprovalsParams,
  ApproveRequestParams,
  RejectRequestParams,
  // SLA
  GetSlaDetailsParams,
  ListActiveSLAsParams,
  // Users & Groups
  ListUsersParams,
  CreateUserParams,
  UpdateUserParams,
  ListGroupsParams,
  CreateGroupParams,
  UpdateGroupParams,
  AddUserToGroupParams,
  RemoveUserFromGroupParams,
  // Reporting
  ListReportsParams,
  GetReportParams,
  RunReportParams,
  CreateReportParams,
  GetPerformanceAnalyticsParams,
  TrendQueryParams,
  RunAggregateQueryParams,
  ExportReportDataParams,
  // ATF
  ListAtfSuitesParams,
  GetAtfSuiteParams,
  RunAtfSuiteParams,
  ListAtfTestsParams,
  GetAtfTestParams,
  RunAtfTestParams,
  GetAtfSuiteResultParams,
  ListAtfTestResultsParams,
  GetAtfTestResultParams,
  GetAtfFailureInsightParams,
  ListAtfStepsParams,
  // AI
  NlqQueryParams,
  AiSearchParams,
  GenerateSummaryParams,
  SuggestResolutionParams,
  GenerateWorkNotesParams,
  CategorizeIncidentParams,
  PredictiveScoreParams,
  GetVirtualAgentTopicsParams,
  TriggerAgenticPlaybookParams,
  // Scripting
  ListBusinessRulesParams,
  GetBusinessRuleParams,
  CreateBusinessRuleParams,
  UpdateBusinessRuleParams,
  ListScriptIncludesParams,
  GetScriptIncludeParams,
  CreateScriptIncludeParams,
  UpdateScriptIncludeParams,
  ListClientScriptsParams,
  GetClientScriptParams,
  ListChangesetsParams,
  GetChangesetParams,
  CommitChangesetParams,
  PublishChangesetParams,
  // Agile
  CreateStoryParams,
  UpdateStoryParams,
  ListStoriesParams,
  CreateEpicParams,
  UpdateEpicParams,
  ListEpicsParams,
  CreateScrumTaskParams,
  UpdateScrumTaskParams,
  ListScrumTasksParams,
  // Analytics
  GetSysLogParams,
  ListScheduledJobsParams,
  // Legacy
  NaturalLanguageSearchParams,
  NaturalLanguageUpdateParams,
} from './types.js';
