// ─── Core Infrastructure Types ───────────────────────────────────────────────

/**
 * Execution context for API calls:
 * - service-account: one shared account for all queries (default)
 * - per-user:        each user authenticates with their own token
 * - impersonation:   service account with X-Sn-Impersonate header per user
 */
export type AuthMode = 'service-account' | 'per-user' | 'impersonation';

/** OAuth grant type — defaults to 'password' for backward compatibility. */
export type OAuthGrantType = 'password' | 'refresh_token' | 'client_credentials' | 'jwt';

/** Lifecycle hooks for instrumentation, caching, and logging. */
export interface RequestHooks {
  /** Called before each request. Return a modified RequestInit to override. */
  onRequest?: (ctx: { url: string; options: RequestInit }) => void | RequestInit | Promise<void | RequestInit>;
  /** Called after each successful response (status < 400). */
  onResponse?: (ctx: { url: string; status: number; durationMs: number }) => void;
  /** Called before each retry. */
  onRetry?: (ctx: { url: string; attempt: number; delayMs: number; error: string }) => void;
}

export interface ServiceNowConfig {
  instanceUrl: string;
  authMethod: 'oauth' | 'basic';
  /** Execution context — defaults to 'service-account' */
  authMode?: AuthMode;
  /** For impersonation mode: the sys_id of the user to impersonate */
  impersonateUserSysId?: string;
  /** For per-user mode: pre-loaded Bearer token (from keychain / auth store) */
  perUserBearerToken?: string;
  oauth?: {
    clientId?: string;
    clientSecret?: string;
    username?: string;
    password?: string;
    /** Grant type — defaults to 'password'. */
    grantType?: OAuthGrantType;
    /** For 'refresh_token' grant. */
    refreshToken?: string;
    /** For 'jwt' grant (RFC 7523 assertion). */
    jwtAssertion?: string;
  };
  basic?: {
    username?: string;
    password?: string;
  };
  maxRetries?: number;
  retryDelayMs?: number;
  requestTimeoutMs?: number;
  /** Lifecycle hooks (instrumentation, caching, logging). */
  hooks?: RequestHooks;
  /** Invoked whenever new OAuth tokens are obtained, so callers can persist them. */
  onTokenRefresh?: (tokens: { accessToken: string; refreshToken?: string; expiresAt: number }) => void;
  /**
   * Path of an optional Scripted REST API that runs server scripts (for example "/api/x_acme/exec").
   * When set, executeScript() posts `{ script, scope }` to it. Falls back to the SCRIPT_EXEC_ENDPOINT
   * environment variable. Without it, executeScript() uses a one-time scheduled job.
   */
  scriptExecEndpoint?: string;
}

// ─── Server-side scripts ────────────────────────────────────────────────────────

export interface ExecuteScriptOptions {
  /** How long to wait for the scheduled job to report back (default 90000 ms). */
  timeoutMs?: number;
  /** How often to check for the result (default 3000 ms). */
  pollIntervalMs?: number;
}

export interface ScriptExecResult {
  status: number;
  /** False when the script threw. */
  ok: boolean;
  /** The script's return value (scripts are wrapped in a function, so `return x` works). */
  result: unknown;
  /** The error message when the script threw. */
  error: string | null;
  /** Same as `result`. Kept for code written against 2.2 and earlier. */
  output: unknown;
  scope: string;
  /** Which path ran the script. */
  via: 'endpoint' | 'scheduled-job';
}

// ─── Schema / Dictionary ───────────────────────────────────────────────────────

export interface DictionaryColumn {
  element: string;
  column_label: string;
  internal_type: string;
  max_length: number | null;
  mandatory: boolean;
  read_only: boolean;
  reference: string | null;
  default_value: string | null;
}

export interface TableDictionary {
  table: string;
  columns: DictionaryColumn[];
}

// ─── Attachments ───────────────────────────────────────────────────────────────

export interface AttachmentMeta {
  sys_id: string;
  file_name: string;
  content_type: string;
  size_bytes: string;
  table_name: string;
  table_sys_id: string;
  download_link: string;
  [key: string]: unknown;
}

// ─── Import Sets ───────────────────────────────────────────────────────────────

export interface ImportSetResult {
  import_set: string;
  staging_table: string;
  result: Array<{ transform_map?: string; table?: string; display_name?: string; display_value?: string; record_link?: string; status?: string; sys_id?: string; error_message?: string }>;
}

// ─── Record history ────────────────────────────────────────────────────────────

/** Options for getRecordHistory. All filters are optional. */
export interface RecordHistoryOptions {
  /** Only changes to this field, e.g. 'priority'. */
  field?: string;
  /** Only changes made by this user name (sys_created_by). */
  user?: string;
  /** Only changes on or after this date: YYYY-MM-DD or YYYY-MM-DD HH:MM:SS (UTC). */
  since?: string;
  /** Changes per page. Default 50, max 200. */
  limit?: number;
  /** Changes to skip, for the next page. Default 0. */
  offset?: number;
  /** Also read work notes and comments (sys_journal_field) on the first page. Default true. */
  includeJournal?: boolean;
}

/** One changed field from sys_audit. */
export interface RecordHistoryChange {
  /** sys_created_on of the audit row, UTC. */
  when: string;
  user: string;
  field: string;
  oldValue: string;
  newValue: string;
  reason?: string;
  /** Update count of the record when the change was made (record_checkpoint). */
  update?: number;
}

/** One work note or comment from sys_journal_field. */
export interface RecordJournalEntry {
  when: string;
  user: string;
  field: string;
  text: string;
}

/** Change history of one record, newest first. Same data as the MCP get_record_history tool, without label lookups. */
export interface RecordHistory {
  table: string;
  sysId: string;
  /** Set when the record was found by number. */
  number?: string;
  count: number;
  /** Total audit rows matching the filters, when ServiceNow reports it. */
  total?: number;
  offset: number;
  limit: number;
  changes: RecordHistoryChange[];
  /** Work notes and comments (first page only, when includeJournal is not false and readable). */
  journal?: RecordJournalEntry[];
  /** Offset of the next page, when there is one. */
  nextOffset?: number;
}

export interface InstanceStats {
  instanceUrl: string;
  version: string | null;
  buildName: string | null;
  buildTag: string | null;
  buildDate: string | null;
  nodeName: string | null;
}

/**
 * sysparm_display_value: false returns raw values (default), true returns display values,
 * 'all' returns `{ value, display_value }` objects for every field.
 */
export type DisplayValueMode = boolean | 'true' | 'false' | 'all';

/** Table API read options shared by queries and single-record reads. */
export interface TableReadOptions {
  /** Comma-separated fields to return. */
  fields?: string;
  /** sysparm_display_value. Default false (raw values). */
  displayValue?: DisplayValueMode;
  /** sysparm_exclude_reference_link. Default true (no `link` on reference fields). */
  excludeReferenceLink?: boolean;
  /** sysparm_view: a UI view (for example "mobile") that decides which fields come back. */
  view?: string;
  /** sysparm_query_no_domain: include records from all domains you can access. */
  queryNoDomain?: boolean;
}

/** Table API write options for createRecord and updateRecord. */
export interface TableWriteOptions extends Omit<TableReadOptions, 'queryNoDomain'> {
  /** sysparm_input_display_value: treat the values you send as display values (for example a user name for a reference). */
  inputDisplayValue?: boolean;
}

export interface QueryRecordsParams extends TableReadOptions {
  table: string;
  query?: string;
  limit?: number;
  orderBy?: string;
  offset?: number;
  /** sysparm_no_count: skip the total count. Faster on big tables; `total` is then undefined. */
  noCount?: boolean;
}

export interface QueryRecordsResponse {
  /** Records in this response. */
  count: number;
  records: ServiceNowRecord[];
  /** Total matching records, from the X-Total-Count header. Undefined when ServiceNow doesn't send it. */
  total?: number;
}

/** Paging mode for large reads. */
export type PagingMode = 'offset' | 'keyset';

export interface QueryPageParams extends QueryRecordsParams {
  /**
   * 'offset' (default) pages with sysparm_offset and keeps your orderBy.
   * 'keyset' orders by sys_id and continues after the last sys_id seen. It stays fast and
   * stable on big tables that change while you read, but can't be combined with orderBy.
   */
  mode?: PagingMode;
  /** Keyset mode: the `nextCursor` from the previous page. */
  cursor?: string | null;
}

export interface RecordPage extends QueryRecordsResponse {
  /** True when another page may exist. */
  hasMore: boolean;
  /** Offset mode: pass as `offset` for the next page. */
  nextOffset?: number;
  /** Keyset mode: pass as `cursor` for the next page. */
  nextCursor?: string;
}

export interface IterateRecordsOptions {
  /** Records per request (default 1000, max 1000). */
  pageSize?: number;
  /** Paging mode (default 'offset'). */
  mode?: PagingMode;
  /** Stop between pages when this signal aborts. */
  signal?: AbortSignal;
}

export interface ServiceNowRecord {
  [key: string]: string | number | boolean | ServiceNowReference | null | undefined;
}

export interface ServiceNowReference {
  value: string;
  display_value: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

export interface ServiceNowApiResponse<T = any> {
  result: T;
}

export interface ServiceNowApiError {
  error: {
    message: string;
    detail?: string;
  };
  status: string;
}

// ─── Core Platform Tool Params ────────────────────────────────────────────────

export interface GetRecordParams {
  table: string;
  sys_id: string;
  fields?: string;
}

export interface GetUserParams {
  user_identifier: string;
}

export interface GetGroupParams {
  group_identifier: string;
}

// ─── CMDB Tool Params ─────────────────────────────────────────────────────────

export interface SearchCmdbCiParams {
  query?: string;
  limit?: number;
}

export interface GetCmdbCiParams {
  ci_sys_id: string;
  fields?: string;
}

export interface ListRelationshipsParams {
  ci_sys_id: string;
}

export interface CreateCmdbCiParams {
  ci_class: string;
  name: string;
  attributes?: Record<string, string>;
}

export interface UpdateCmdbCiParams {
  sys_id: string;
  attributes: Record<string, string>;
}

export interface AddCiRelationshipParams {
  parent_sys_id: string;
  child_sys_id: string;
  type?: string;
}

// ─── ITOM Tool Params ─────────────────────────────────────────────────────────

export interface ListDiscoverySchedulesParams {
  active_only?: boolean;
}

export interface ListMidServersParams {
  active_only?: boolean;
}

export interface ListActiveEventsParams {
  query?: string;
  limit?: number;
}

export interface ServiceMappingSummaryParams {
  service_sys_id: string;
}

export interface CreateEventParams {
  source: string;
  resource: string;
  metric_name: string;
  severity: number;
  description?: string;
  additional_info?: string;
}

export interface UpdateEventParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface ResolveEventParams {
  sys_id: string;
  resolution_notes?: string;
}

// ─── Incident Tool Params ─────────────────────────────────────────────────────

export interface CreateIncidentParams {
  short_description: string;
  urgency?: number;
  impact?: number;
  priority?: number;
  description?: string;
  assignment_group?: string;
  caller_id?: string;
  category?: string;
  subcategory?: string;
}

export interface GetIncidentParams {
  number_or_sysid: string;
}

export interface UpdateIncidentParams {
  sys_id: string;
  fields: Record<string, string | number>;
}

export interface ResolveIncidentParams {
  sys_id: string;
  resolution_code: string;
  resolution_notes: string;
}

export interface CloseIncidentParams {
  sys_id: string;
}

export interface AddWorkNoteParams {
  table: string;
  sys_id: string;
  note: string;
}

export interface AddCommentParams {
  table: string;
  sys_id: string;
  comment: string;
}

// ─── Problem Tool Params ──────────────────────────────────────────────────────

export interface CreateProblemParams {
  short_description: string;
  description?: string;
  assignment_group?: string;
  priority?: number;
}

export interface GetProblemParams {
  number_or_sysid: string;
}

export interface UpdateProblemParams {
  sys_id: string;
  fields: Record<string, string | number>;
}

export interface ResolveProblemParams {
  sys_id: string;
  root_cause: string;
  resolution_notes: string;
}

// ─── Change Request Tool Params ───────────────────────────────────────────────

export interface CreateChangeRequestParams {
  short_description: string;
  assignment_group: string;
  description?: string;
  category?: string;
  priority?: string | number;
  risk?: string | number;
  impact?: string | number;
  urgency?: string | number;
}

export interface GetChangeRequestParams {
  number_or_sysid: string;
}

export interface UpdateChangeRequestParams {
  sys_id: string;
  fields: Record<string, string | number>;
}

export interface ListChangeRequestsParams {
  query?: string;
  state?: string;
  limit?: number;
}

export interface SubmitChangeForApprovalParams {
  sys_id: string;
}

export interface CloseChangeRequestParams {
  sys_id: string;
  close_code: string;
  close_notes: string;
}

// ─── Task Tool Params ─────────────────────────────────────────────────────────

export interface GetTaskParams {
  number_or_sysid: string;
}

export interface UpdateTaskParams {
  sys_id: string;
  fields: Record<string, string | number>;
}

export interface ListMyTasksParams {
  limit?: number;
}

export interface CompleteTaskParams {
  sys_id: string;
  close_notes?: string;
}

// ─── Knowledge Base Tool Params ───────────────────────────────────────────────

export interface ListKnowledgeBasesParams {
  limit?: number;
}

export interface SearchKnowledgeParams {
  query: string;
  limit?: number;
  knowledge_base?: string;
}

export interface GetKnowledgeArticleParams {
  number_or_sysid: string;
}

export interface CreateKnowledgeArticleParams {
  short_description: string;
  text: string;
  knowledge_base_sys_id: string;
  category?: string;
}

export interface UpdateKnowledgeArticleParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface PublishKnowledgeArticleParams {
  sys_id: string;
}

// ─── Service Catalog Tool Params ──────────────────────────────────────────────

export interface ListCatalogItemsParams {
  category?: string;
  limit?: number;
}

export interface SearchCatalogParams {
  query: string;
  limit?: number;
}

export interface GetCatalogItemParams {
  sys_id_or_name: string;
}

export interface OrderCatalogItemParams {
  sys_id: string;
  quantity?: number;
  variables?: Record<string, string>;
}

// ─── Approval Tool Params ─────────────────────────────────────────────────────

export interface GetMyApprovalsParams {
  state?: string;
}

export interface ListApprovalsParams {
  query?: string;
  state?: string;
  limit?: number;
}

export interface ApproveRequestParams {
  sys_id: string;
  comments?: string;
}

export interface RejectRequestParams {
  sys_id: string;
  comments: string;
}

// ─── SLA Tool Params ──────────────────────────────────────────────────────────

export interface GetSlaDetailsParams {
  task_sys_id: string;
}

export interface ListActiveSLAsParams {
  query?: string;
  limit?: number;
}

// ─── User / Group Extended Params ────────────────────────────────────────────

export interface ListUsersParams {
  query?: string;
  limit?: number;
}

export interface CreateUserParams {
  user_name: string;
  email: string;
  first_name: string;
  last_name: string;
  title?: string;
  department?: string;
}

export interface UpdateUserParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface ListGroupsParams {
  query?: string;
  limit?: number;
}

export interface CreateGroupParams {
  name: string;
  description?: string;
  manager?: string;
}

export interface UpdateGroupParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface AddUserToGroupParams {
  user_sys_id: string;
  group_sys_id: string;
}

export interface RemoveUserFromGroupParams {
  member_sys_id: string;
}

// ─── Reporting Tool Params ────────────────────────────────────────────────────

export interface ListReportsParams {
  category?: string;
  limit?: number;
  search?: string;
}

export interface GetReportParams {
  sys_id_or_name: string;
}

export interface RunReportParams {
  sys_id: string;
}

export interface CreateReportParams {
  name: string;
  table: string;
  type: string;
  conditions?: string;
  group_by?: string;
  order_by?: string;
}

export interface GetPerformanceAnalyticsParams {
  widget_sys_id: string;
  time_range?: string;
}

export interface TrendQueryParams {
  table: string;
  date_field: string;
  group_by: string;
  query?: string;
  periods?: number;
}

export interface RunAggregateQueryParams {
  table: string;
  group_by: string;
  aggregate?: string;
  query?: string;
  limit?: number;
}

export interface ExportReportDataParams {
  table: string;
  query?: string;
  fields?: string;
  format?: 'json' | 'csv';
  limit?: number;
}

// ─── ATF Tool Params ──────────────────────────────────────────────────────────

export interface ListAtfSuitesParams {
  active?: boolean;
  query?: string;
  limit?: number;
}

export interface GetAtfSuiteParams {
  sys_id_or_name: string;
}

export interface RunAtfSuiteParams {
  sys_id: string;
}

export interface ListAtfTestsParams {
  suite_sys_id?: string;
  active?: boolean;
  limit?: number;
}

export interface GetAtfTestParams {
  sys_id: string;
}

export interface RunAtfTestParams {
  sys_id: string;
}

export interface GetAtfSuiteResultParams {
  result_sys_id: string;
}

export interface ListAtfTestResultsParams {
  suite_result_sys_id?: string;
  limit?: number;
}

export interface GetAtfTestResultParams {
  result_sys_id: string;
}

export interface GetAtfFailureInsightParams {
  result_sys_id: string;
}

export interface ListAtfStepsParams {
  test_sys_id: string;
}

// ─── Now Assist / AI Tool Params ─────────────────────────────────────────────

export interface NlqQueryParams {
  question: string;
  table?: string;
  limit?: number;
}

export interface AiSearchParams {
  query: string;
  sources?: string[];
  limit?: number;
}

export interface GenerateSummaryParams {
  table: string;
  sys_id: string;
}

export interface SuggestResolutionParams {
  incident_sys_id: string;
}

export interface GenerateWorkNotesParams {
  table: string;
  sys_id: string;
  context?: string;
}

export interface CategorizeIncidentParams {
  short_description: string;
  description?: string;
}

export interface PredictiveScoreParams {
  table: string;
  sys_id: string;
}

export interface GetVirtualAgentTopicsParams {
  active?: boolean;
  category?: string;
  limit?: number;
}

export interface TriggerAgenticPlaybookParams {
  playbook_sys_id: string;
  context?: Record<string, string>;
}

// ─── Scripting Tool Params ────────────────────────────────────────────────────

export interface ListBusinessRulesParams {
  table?: string;
  active?: boolean;
  limit?: number;
}

export interface GetBusinessRuleParams {
  sys_id: string;
}

export interface CreateBusinessRuleParams {
  name: string;
  table: string;
  when: string;
  condition?: string;
  script: string;
  active?: boolean;
  order?: number;
}

export interface UpdateBusinessRuleParams {
  sys_id: string;
  fields: Record<string, string | boolean | number>;
}

export interface ListScriptIncludesParams {
  query?: string;
  active?: boolean;
  limit?: number;
}

export interface GetScriptIncludeParams {
  sys_id_or_name: string;
}

export interface CreateScriptIncludeParams {
  name: string;
  script: string;
  api_name?: string;
  access?: string;
  active?: boolean;
}

export interface UpdateScriptIncludeParams {
  sys_id: string;
  fields: Record<string, string | boolean>;
}

export interface ListClientScriptsParams {
  table?: string;
  type?: string;
  active?: boolean;
  limit?: number;
}

export interface GetClientScriptParams {
  sys_id: string;
}

export interface ListChangesetsParams {
  state?: string;
  limit?: number;
}

export interface GetChangesetParams {
  sys_id_or_name: string;
}

export interface CommitChangesetParams {
  sys_id: string;
}

export interface PublishChangesetParams {
  sys_id: string;
}

// ─── Agile Tool Params ────────────────────────────────────────────────────────

export interface CreateStoryParams {
  short_description: string;
  story_points?: number;
  sprint?: string;
  epic?: string;
  description?: string;
  assigned_to?: string;
}

export interface UpdateStoryParams {
  sys_id: string;
  fields: Record<string, string | number>;
}

export interface ListStoriesParams {
  sprint?: string;
  state?: string;
  limit?: number;
}

export interface CreateEpicParams {
  short_description: string;
  description?: string;
  project?: string;
}

export interface UpdateEpicParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface ListEpicsParams {
  project?: string;
  state?: string;
  limit?: number;
}

export interface CreateScrumTaskParams {
  short_description: string;
  story_sys_id?: string;
  assigned_to?: string;
}

export interface UpdateScrumTaskParams {
  sys_id: string;
  fields: Record<string, string>;
}

export interface ListScrumTasksParams {
  story_sys_id?: string;
  assigned_to?: string;
  limit?: number;
}

// ─── Analytics Tool Params ────────────────────────────────────────────────────

export interface GetSysLogParams {
  query?: string;
  limit?: number;
}

export interface ListScheduledJobsParams {
  active?: boolean;
  query?: string;
  limit?: number;
}

// ─── Natural Language Tool Params (legacy) ────────────────────────────────────

export interface NaturalLanguageSearchParams {
  query: string;
  limit?: number;
}

export interface NaturalLanguageUpdateParams {
  instruction: string;
  table: string;
}

// ─── Batch API Types ──────────────────────────────────────────────────────────

export interface BatchHeader {
  name: string;
  value: string;
}

export interface BatchRequestItem {
  id?: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path such as /api/now/table/incident, or a full instance URL. */
  url: string;
  /** Extra headers, as an object or a name/value array. JSON Content-Type and Accept are added by default. */
  headers?: Record<string, string> | BatchHeader[];
  /** Object (sent as JSON) or string. The SDK Base64-encodes it for you. */
  body?: unknown;
  /** Leave response headers out of this sub-response. */
  excludeResponseHeaders?: boolean;
}

/** One sub-request exactly as the Batch API receives it. */
export interface BatchRestRequest {
  id: string;
  method: string;
  url: string;
  headers: BatchHeader[];
  /** Base64-encoded body. */
  body?: string;
  exclude_response_headers?: boolean;
}

export interface BatchResponseItem {
  id?: string;
  /** HTTP status of the sub-request. 0 means ServiceNow did not run it. */
  status_code: number;
  status_text?: string;
  headers?: Record<string, string>;
  /** Decoded, JSON-parsed body. */
  body: unknown;
  error?: string;
}

/** Raw Batch API response. Bodies are Base64 strings until parseBatchResponse decodes them. */
export interface BatchResponse {
  batch_request_id?: string;
  serviced_requests: Array<{
    id: string;
    status_code: number;
    status_text?: string;
    headers?: BatchHeader[];
    body?: string;
    body_encoding?: string;
    execution_time?: number;
  }>;
  unserviced_requests?: Array<string | { id: string }>;
}
