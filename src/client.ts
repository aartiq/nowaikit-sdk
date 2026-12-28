import type {
  AuthMode,
  ServiceNowConfig,
  QueryRecordsParams,
  QueryRecordsResponse,
  OAuthTokenResponse,
  ServiceNowApiResponse,
  ServiceNowRecord,
  BatchRequestItem,
  BatchResponseItem,
  RequestHooks,
  OAuthGrantType,
  DictionaryColumn,
  TableDictionary,
  AttachmentMeta,
  ImportSetResult,
  InstanceStats,
  ExecuteScriptOptions,
  ScriptExecResult,
  TableReadOptions,
  TableWriteOptions,
  QueryPageParams,
  RecordPage,
  IterateRecordsOptions,
  RecordHistory,
  RecordHistoryChange,
  RecordHistoryOptions,
  RecordJournalEntry,
} from './types.js';
import { ServiceNowError, UnconfirmedWriteError } from './errors.js';
import { validateTableName, validateSysId, validateQuery, validateQueryValue } from './helpers.js';
import { buildBatchPayload, parseBatchResponse, BATCH_MAX_REQUESTS } from './batch.js';
import { base64Encode, base64FromBytes, bytesFromBase64 } from './encoding.js';
import { withoutSecrets } from './secrets.js';

/** ServiceNow keeps at most 65,000 characters in a user preference. */
const MAX_SCRIPT_RESULT = 64_000;

/** Minimal view of response headers the client reads. */
type ResponseHeaders = { get(name: string): string | null };

/** Simple logger that writes to stderr (non-intrusive for MCP/CLI). */
const logger = {
  debug(message: string, _data?: unknown): void {
    if (process.env.NOWAIKIT_DEBUG === 'true') console.error(`[DEBUG] ${message}`);
  },
  info(message: string, _data?: unknown): void {
    console.error(`[INFO] ${message}`);
  },
  warn(message: string, _data?: unknown): void {
    console.error(`[WARN] ${message}`);
  },
};

/** Build the common Table API read parameters. */
function tableParams(opts: TableReadOptions): URLSearchParams {
  const p = new URLSearchParams();
  p.set('sysparm_exclude_reference_link', opts.excludeReferenceLink === false ? 'false' : 'true');
  if (opts.fields) p.set('sysparm_fields', opts.fields);
  if (opts.displayValue !== undefined) p.set('sysparm_display_value', String(opts.displayValue));
  if (opts.view) p.set('sysparm_view', opts.view);
  if (opts.queryNoDomain) p.set('sysparm_query_no_domain', 'true');
  return p;
}

/** Query string for Table API writes ('' when there are no options). */
function writeQuery(opts?: TableWriteOptions): string {
  if (!opts) return '';
  const p = new URLSearchParams();
  if (opts.fields) p.set('sysparm_fields', opts.fields);
  if (opts.displayValue !== undefined) p.set('sysparm_display_value', String(opts.displayValue));
  if (opts.excludeReferenceLink !== undefined) p.set('sysparm_exclude_reference_link', String(opts.excludeReferenceLink));
  if (opts.inputDisplayValue) p.set('sysparm_input_display_value', 'true');
  if (opts.view) p.set('sysparm_view', opts.view);
  const q = p.toString();
  return q ? `?${q}` : '';
}

/** sys_id from a raw value or a display_value=all object. */
function sysIdOf(v: unknown): string | undefined {
  if (v && typeof v === 'object' && 'value' in v) return String((v as { value: unknown }).value);
  return v ? String(v) : undefined;
}

/** Wrap a low-level failure in a ServiceNowError with the method's own code, keeping the unconfirmed flag. */
function failure(error: unknown, message: string, code: string): ServiceNowError {
  const wrapped = new ServiceNowError(message, code);
  if ((error as { unconfirmed?: boolean } | null)?.unconfirmed === true) wrapped.unconfirmed = true;
  return wrapped;
}

/** Retry-After as milliseconds. Accepts delta-seconds or an HTTP date. Undefined when absent or unusable. */
function retryAfterMs(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || String(value).trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/**
 * ServiceNow's Stats API takes `having` as aggregate^field^operator^value, for example
 * `count^sys_id^>^5`, and refuses anything else. Accept the readable form as well: `COUNT>5`,
 * `AVG:reassignment_count>=2`. A clause that already uses ^ is sent as it is.
 */
export function havingClause(having: string): string {
  const text = having.trim();
  if (text.includes('^')) return text;
  const m = /^(count|avg|sum|min|max)(?:\s*:\s*([a-z][a-z0-9_.]*))?\s*(>=|<=|!=|=|>|<)\s*(-?\d+(?:\.\d+)?)$/i.exec(text);
  const fn = m?.[1].toLowerCase();
  const field = m?.[2] ?? (fn === 'count' ? 'sys_id' : undefined);
  if (!m || !field) {
    throw new ServiceNowError(
      `Invalid having clause "${having}". Use COUNT>5, AVG:field>10 (also SUM, MIN, MAX), or aggregate^field^operator^value, for example count^sys_id^>^5.`,
      'VALIDATION_ERROR',
    );
  }
  return `${fn}^${field}^${m[3]}^${m[4]}`;
}

export class ServiceNowClient {
  private baseUrl: string;
  private authMethod: 'oauth' | 'basic';
  private authMode: AuthMode;
  private oauthConfig?: ServiceNowConfig['oauth'];
  private basicConfig?: ServiceNowConfig['basic'];
  private maxRetries: number;
  private retryDelayMs: number;
  private requestTimeoutMs: number;
  private impersonateUserSysId?: string;
  private perUserBearerToken?: string;
  private accessToken?: string;
  private tokenExpiry?: number;
  private refreshToken?: string;
  private hooks?: RequestHooks;
  private onTokenRefresh?: ServiceNowConfig['onTokenRefresh'];
  private scriptExecEndpoint?: string;

  constructor(config: ServiceNowConfig) {
    this.baseUrl = config.instanceUrl.replace(/\/$/, '');
    this.authMethod = config.authMethod;
    this.authMode = config.authMode || 'service-account';
    this.oauthConfig = config.oauth;
    this.basicConfig = config.basic;
    this.maxRetries = config.maxRetries ?? 3;
    this.retryDelayMs = config.retryDelayMs ?? 1000;
    this.requestTimeoutMs = config.requestTimeoutMs || 30000;
    this.impersonateUserSysId = config.impersonateUserSysId;
    this.perUserBearerToken = config.perUserBearerToken;
    this.refreshToken = config.oauth?.refreshToken;
    this.hooks = config.hooks;
    this.onTokenRefresh = config.onTokenRefresh;
    this.scriptExecEndpoint = config.scriptExecEndpoint;
  }

  /** Return the base instance URL. */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Low-level authenticated request helper for trusted SDK submodules
   * (e.g. NowAssistClient). Prefer the typed domain methods where they exist.
   * @internal
   */
  async apiRequest<T = any>(url: string, options: RequestInit = {}): Promise<T> {
    await this.authenticate();
    return this.request<T>(url, options);
  }

  /** Return a copy configured for a specific user context. */
  withUser(options: { sysId?: string; bearerToken?: string }): ServiceNowClient {
    const copy = Object.create(Object.getPrototypeOf(this)) as ServiceNowClient;
    Object.assign(copy, this);
    if (options.sysId) {
      copy.authMode = 'impersonation';
      copy.impersonateUserSysId = options.sysId;
    }
    if (options.bearerToken) {
      copy.authMode = 'per-user';
      copy.perUserBearerToken = options.bearerToken;
    }
    return copy;
  }

  // ─── Authentication ────────────────────────────────────────────────────────

  private async authenticate(): Promise<void> {
    if (this.authMethod === 'basic') return;
    if (this.authMode === 'per-user' && this.perUserBearerToken) return;

    if (this.accessToken && this.tokenExpiry && Date.now() < this.tokenExpiry) return;

    if (!this.oauthConfig?.clientId || !this.oauthConfig?.clientSecret) {
      throw new ServiceNowError('OAuth client ID and secret are required', 'AUTHENTICATION_FAILED');
    }

    // If a token has expired but we hold a refresh token, prefer refreshing.
    const grant: OAuthGrantType =
      this.refreshToken && this.oauthConfig.grantType !== 'client_credentials'
        ? 'refresh_token'
        : (this.oauthConfig.grantType || 'password');

    const body = new URLSearchParams({
      client_id: this.oauthConfig.clientId,
      client_secret: this.oauthConfig.clientSecret,
    });

    switch (grant) {
      case 'refresh_token':
        if (!this.refreshToken) throw new ServiceNowError('No refresh token available', 'AUTHENTICATION_FAILED');
        body.set('grant_type', 'refresh_token');
        body.set('refresh_token', this.refreshToken);
        break;
      case 'client_credentials':
        body.set('grant_type', 'client_credentials');
        break;
      case 'jwt':
        if (!this.oauthConfig.jwtAssertion) throw new ServiceNowError('JWT assertion required for jwt grant', 'AUTHENTICATION_FAILED');
        body.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        body.set('assertion', this.oauthConfig.jwtAssertion);
        break;
      case 'password':
      default:
        if (!this.oauthConfig.username || !this.oauthConfig.password) {
          throw new ServiceNowError('Username and password are required for OAuth password grant', 'AUTHENTICATION_FAILED');
        }
        body.set('grant_type', 'password');
        body.set('username', this.oauthConfig.username);
        body.set('password', this.oauthConfig.password);
        break;
    }

    const tokenUrl = `${this.baseUrl}/oauth_token.do`;
    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      if (!response.ok) {
        // A failed refresh falls back to the configured primary grant once.
        if (grant === 'refresh_token') {
          this.refreshToken = undefined;
          return this.authenticate();
        }
        throw new ServiceNowError(
          `OAuth authentication failed: ${response.status} ${response.statusText}`,
          'AUTHENTICATION_FAILED'
        );
      }

      const tokenData = await response.json() as OAuthTokenResponse;
      this.accessToken = tokenData.access_token;
      this.tokenExpiry = Date.now() + (tokenData.expires_in * 1000 * 0.9);
      if (tokenData.refresh_token) this.refreshToken = tokenData.refresh_token;
      this.onTokenRefresh?.({ accessToken: this.accessToken, refreshToken: this.refreshToken, expiresAt: this.tokenExpiry });
      logger.debug(`OAuth token acquired (${grant})`);
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw new ServiceNowError(
        `OAuth authentication error: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'AUTHENTICATION_FAILED'
      );
    }
  }

  private getAuthHeader(): string {
    if (this.authMode === 'per-user' && this.perUserBearerToken) {
      return `Bearer ${this.perUserBearerToken}`;
    }
    if (this.authMethod === 'basic') {
      if (!this.basicConfig?.username || !this.basicConfig?.password) {
        throw new ServiceNowError('Username and password are required for Basic auth', 'AUTHENTICATION_FAILED');
      }
      return `Basic ${base64Encode(`${this.basicConfig.username}:${this.basicConfig.password}`)}`;
    }
    if (!this.accessToken) {
      throw new ServiceNowError('OAuth token not available. Call authenticate() first.', 'AUTHENTICATION_FAILED');
    }
    return `Bearer ${this.accessToken}`;
  }

  private getImpersonateHeader(): string | undefined {
    if (this.authMode === 'impersonation' && this.impersonateUserSysId) {
      return this.impersonateUserSysId;
    }
    return undefined;
  }

  // ─── HTTP Request Layer ────────────────────────────────────────────────────

  private async request<T>(url: string, options: RequestInit = {}): Promise<T> {
    return (await this.requestWithMeta<T>(url, options)).data;
  }

  /** Same as request(), but also returns the response headers (X-Total-Count, Link, rate limits). */
  private async requestWithMeta<T>(url: string, options: RequestInit = {}): Promise<{ data: T; headers: ResponseHeaders }> {
    let lastError: Error | undefined;
    // Only reads are replayed. A write (POST, PATCH, PUT, DELETE) that timed out or lost its
    // connection may already be committed, so sending it again can create a duplicate record.
    // Writes are sent again only on 429 and 503, where the server did not process the request.
    let method = String(options.method || 'GET').toUpperCase();
    let canReplay = method === 'GET' || method === 'HEAD';

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const controller = new AbortController();
        timeout = setTimeout(() => { timedOut = true; controller.abort(); }, this.requestTimeoutMs);

        const extraHeaders: Record<string, string> = {};
        const impersonateHeader = this.getImpersonateHeader();
        if (impersonateHeader) extraHeaders['X-Sn-Impersonate'] = impersonateHeader;

        let fetchOptions: RequestInit = {
          ...options,
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': this.getAuthHeader(),
            ...extraHeaders,
            ...options.headers,
          },
        };

        // onRequest hook may override the request init.
        if (this.hooks?.onRequest) {
          const override = await this.hooks.onRequest({ url, options: fetchOptions });
          if (override) fetchOptions = { ...fetchOptions, ...override };
        }
        method = String(fetchOptions.method || 'GET').toUpperCase();
        canReplay = method === 'GET' || method === 'HEAD';

        const startedAt = Date.now();
        const response = await fetch(url, fetchOptions);
        clearTimeout(timeout);

        if (!response.ok) {
          // 429 and 503 mean the server did not process the request, so any method can be sent again.
          if ((response.status === 429 || response.status === 503) && attempt < this.maxRetries) {
            const delay = retryAfterMs(response.headers?.get?.('retry-after')) ?? this.retryDelayMs * Math.pow(2, attempt);
            this.hooks?.onRetry?.({ url, attempt: attempt + 1, delayMs: delay, error: `HTTP ${response.status}` });
            await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }

          const errorText = await response.text();
          let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
          try {
            const errorJson = JSON.parse(errorText);
            if (errorJson.error?.message) errorMessage = errorJson.error.message;
          } catch { /* not JSON */ }

          let errorCode = 'API_ERROR';
          if (response.status === 401) errorCode = 'AUTHENTICATION_FAILED';
          else if (response.status === 403) errorCode = 'INSUFFICIENT_PRIVILEGES';
          else if (response.status === 404) errorCode = 'NOT_FOUND';
          else if (response.status === 400) errorCode = 'INVALID_REQUEST';
          else if (response.status === 429) errorCode = 'RATE_LIMITED';

          throw new ServiceNowError(errorMessage, errorCode);
        }

        this.hooks?.onResponse?.({ url, status: response.status, durationMs: Date.now() - startedAt });
        // DELETE returns 204 with no body; don't treat that as a failure (and retry a delete that worked).
        const emptyBody = response.status === 204 || response.headers?.get?.('content-length') === '0';
        const data = emptyBody ? undefined : withoutSecrets(await response.json(), url);
        return { data: data as T, headers: response.headers };
      } catch (error) {
        if (timeout) clearTimeout(timeout);
        lastError = error instanceof Error ? error : new Error('Unknown error');

        if (error instanceof ServiceNowError) {
          if (['AUTHENTICATION_FAILED', 'INVALID_REQUEST', 'NOT_FOUND'].includes(error.code)) throw error;
          // The server answered a write with an error. Report it, never send the write again.
          if (!canReplay) throw error;
        } else if (!canReplay) {
          if (timedOut) {
            // Thrown as a plain AbortError so each method keeps its own code (CREATE_FAILED and so on).
            throw new UnconfirmedWriteError(
              `the ${method} request timed out after ${this.requestTimeoutMs}ms with no answer from ServiceNow. ` +
              'It may still have been committed, so it was not sent again. Check the record before trying again.'
            );
          }
          // Network error on a write: the request may have reached the instance. Fail without a replay.
          break;
        }

        if (attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt);
          this.hooks?.onRetry?.({ url, attempt: attempt + 1, delayMs: delay, error: lastError.message });
          logger.warn(`Request failed, retrying in ${delay}ms (attempt ${attempt + 1}/${this.maxRetries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
      }
    }

    if (lastError) {
      const cause = (lastError as Error & { cause?: Error }).cause;
      if (cause) {
        throw new ServiceNowError(
          `Request failed: ${cause.message}`,
          (cause as Error & { code?: string }).code || 'NETWORK_ERROR'
        );
      }
      throw lastError;
    }
    throw new Error('Request failed after retries');
  }

  // ─── Table API ─────────────────────────────────────────────────────────────

  async queryRecords(params: QueryRecordsParams): Promise<QueryRecordsResponse> {
    validateTableName(params.table);
    if (params.query) validateQuery(params.query);
    await this.authenticate();

    const queryParams = tableParams(params);

    let query = params.query || '';
    if (params.orderBy) {
      // ServiceNow descending syntax is ORDERBYDESC<field> (not ORDERBY<field>^ORDERBYDESC).
      const clause = params.orderBy.startsWith('-') ? `ORDERBYDESC${params.orderBy.substring(1)}` : `ORDERBY${params.orderBy}`;
      query = query ? `${query}^${clause}` : clause;
    }
    if (query) queryParams.set('sysparm_query', query);

    queryParams.set('sysparm_limit', params.limit !== undefined ? Math.min(params.limit, 1000).toString() : '10');
    if (params.offset !== undefined) queryParams.set('sysparm_offset', params.offset.toString());
    if (params.noCount) queryParams.set('sysparm_no_count', 'true');

    const url = `${this.baseUrl}/api/now/table/${params.table}?${queryParams.toString()}`;
    logger.info(`Querying table: ${params.table}`);

    try {
      const { data, headers } = await this.requestWithMeta<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      const records = data?.result ?? [];
      // With sysparm_no_count ServiceNow still sends X-Total-Count, but it only counts this page.
      const totalHeader = params.noCount ? null : headers?.get?.('x-total-count');
      const total = totalHeader !== null && totalHeader !== undefined && totalHeader !== '' ? Number(totalHeader) : undefined;
      return {
        count: records.length,
        records,
        ...(total !== undefined && Number.isFinite(total) ? { total } : {}),
      };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw new ServiceNowError(
        `Failed to query records: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'QUERY_FAILED'
      );
    }
  }

  /**
   * Fetch one page of records and say how to get the next one.
   *
   * Offset mode (default) uses sysparm_offset and keeps your orderBy. Keyset mode orders by
   * sys_id and asks for `sys_id>` the last one seen, which stays fast deep into big tables and
   * doesn't skip or repeat rows when records are added while you read.
   *
   * @example
   * let page = await sn.queryPage({ table: 'cmdb_ci', mode: 'keyset', limit: 1000 });
   * while (page.hasMore) page = await sn.queryPage({ table: 'cmdb_ci', mode: 'keyset', limit: 1000, cursor: page.nextCursor });
   */
  async queryPage(params: QueryPageParams): Promise<RecordPage> {
    const limit = Math.min(params.limit ?? 100, 1000);
    const { mode = 'offset', cursor, ...rest } = params;

    if (mode === 'keyset') {
      if (params.orderBy && params.orderBy.replace(/^-/, '') !== 'sys_id') {
        throw new ServiceNowError('Keyset paging orders by sys_id, so orderBy cannot be used with it. Use offset mode instead.', 'INVALID_REQUEST');
      }
      if (cursor) validateSysId(cursor);
      if (params.offset) throw new ServiceNowError('Keyset paging uses cursor, not offset', 'INVALID_REQUEST');
      const parts = [params.query, cursor ? `sys_id>${cursor}` : '', 'ORDERBYsys_id'].filter(Boolean);
      let fields = params.fields;
      if (fields && !fields.split(',').map((f) => f.trim()).includes('sys_id')) fields = `${fields},sys_id`;
      const res = await this.queryRecords({ ...rest, query: parts.join('^'), orderBy: undefined, fields, limit, offset: undefined });
      const last = res.records[res.records.length - 1];
      const lastId = last ? sysIdOf(last.sys_id) : undefined;
      const hasMore = res.count === limit && !!lastId;
      return { ...res, hasMore, ...(hasMore ? { nextCursor: lastId } : {}) };
    }

    const offset = params.offset ?? 0;
    const res = await this.queryRecords({ ...rest, limit, offset });
    const hasMore = res.total !== undefined ? offset + res.count < res.total : res.count === limit;
    return { ...res, hasMore, ...(hasMore ? { nextOffset: offset + res.count } : {}) };
  }

  async getTableSchema(tableName: string): Promise<{ table: string; columns: Array<{ element: string; value_sample: unknown }> }> {
    validateTableName(tableName);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/table/${tableName}?sysparm_exclude_reference_link=true&sysparm_limit=1`;
    logger.info(`Getting schema for table: ${tableName}`);

    try {
      const response = await this.request<ServiceNowApiResponse<any[]>>(url);
      if (response.result && response.result.length > 0) {
        const sample = response.result[0];
        return { table: tableName, columns: Object.keys(sample).map(key => ({ element: key, value_sample: sample[key] })) };
      }
      // Empty table: fall back to the real dictionary so callers still get columns.
      try {
        const dict = await this.getDictionary(tableName);
        return { table: tableName, columns: dict.columns.map((c) => ({ element: c.element, value_sample: null })) };
      } catch {
        return { table: tableName, columns: [] };
      }
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get table schema: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  /** Resolve the table inheritance chain (leaf first, then parents) via sys_db_object.super_class. */
  private async getTableHierarchy(tableName: string): Promise<string[]> {
    const chain: string[] = [tableName];
    let current = tableName;
    // Bounded walk to avoid pathological loops.
    for (let i = 0; i < 12; i++) {
      const url = `${this.baseUrl}/api/now/table/sys_db_object?sysparm_query=${encodeURIComponent(`name=${current}`)}&sysparm_fields=super_class.name&sysparm_exclude_reference_link=true&sysparm_limit=1&sysparm_display_value=all`;
      const resp = await this.request<ServiceNowApiResponse<any[]>>(url);
      const row = resp.result?.[0];
      const parent = row ? ((row['super_class.name'] && typeof row['super_class.name'] === 'object') ? row['super_class.name'].value : row['super_class.name']) : '';
      if (!parent || chain.includes(parent)) break;
      chain.push(parent);
      current = parent;
    }
    return chain;
  }

  /**
   * Return the real column dictionary for a table from `sys_dictionary` -
   * type, label, mandatory, read-only, reference target, max length, default.
   * Includes inherited columns from parent tables (resolved via the table hierarchy).
   */
  async getDictionary(tableName: string): Promise<TableDictionary> {
    validateTableName(tableName);
    await this.authenticate();
    const fields = 'element,column_label,internal_type,max_length,mandatory,read_only,reference,default_value';
    let hierarchy: string[] = [tableName];
    try {
      hierarchy = await this.getTableHierarchy(tableName);
    } catch { /* fall back to leaf-only */ }
    const query = `${hierarchy.map((t) => `name=${t}`).join('^OR')}^elementISNOTEMPTY`;
    const url = `${this.baseUrl}/api/now/table/sys_dictionary?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=${encodeURIComponent(fields + ',internal_type.name,reference.name')}&sysparm_exclude_reference_link=true&sysparm_limit=2000&sysparm_display_value=all`;
    logger.info(`Getting dictionary for table: ${tableName} (hierarchy: ${hierarchy.join(' < ')})`);
    try {
      const response = await this.request<ServiceNowApiResponse<any[]>>(url);
      const rows = response.result || [];
      const columns: DictionaryColumn[] = rows.map((r) => {
        const val = (f: string) => (r[f] && typeof r[f] === 'object' ? r[f].value : r[f]) ?? '';
        const disp = (f: string) => (r[f] && typeof r[f] === 'object' ? r[f].display_value : r[f]) ?? '';
        const maxLen = Number(val('max_length'));
        return {
          element: String(val('element')),
          column_label: String(disp('column_label') || val('column_label')),
          internal_type: String(disp('internal_type') || val('internal_type')),
          max_length: Number.isFinite(maxLen) && maxLen > 0 ? maxLen : null,
          mandatory: String(val('mandatory')) === 'true',
          read_only: String(val('read_only')) === 'true',
          reference: val('reference') ? String(disp('reference') || val('reference')) : null,
          default_value: val('default_value') ? String(val('default_value')) : null,
        };
      }).filter((c) => c.element);
      // Dedupe by element: a child table's override wins over the inherited parent row.
      const byElement = new Map<string, DictionaryColumn>();
      for (const col of columns) {
        if (!byElement.has(col.element)) byElement.set(col.element, col);
      }
      return { table: tableName, columns: Array.from(byElement.values()) };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get dictionary: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  /**
   * Async iterator over every record matching the query, page by page. Avoids the 1000-row cap
   * of a single queryRecords() call. `params.limit` caps the total number of records yielded.
   *
   * The second argument is a page size (as in 2.2) or options: `{ pageSize, mode: 'keyset', signal }`.
   * Use keyset mode for big exports (see queryPage).
   */
  async *iterateRecords(params: QueryRecordsParams, pageSizeOrOptions: number | IterateRecordsOptions = 1000): AsyncGenerator<ServiceNowRecord, void, unknown> {
    const opts: IterateRecordsOptions = typeof pageSizeOrOptions === 'number' ? { pageSize: pageSizeOrOptions } : pageSizeOrOptions;
    const pageSize = Math.min(Math.max(opts.pageSize ?? 1000, 1), 1000);
    const mode = opts.mode ?? 'offset';
    const hardLimit = params.limit;
    let yielded = 0;
    let offset = params.offset ?? 0;
    let cursor: string | undefined;
    // The total count is only needed once; skip it on later pages.
    let noCount = params.noCount;

    for (;;) {
      if (opts.signal?.aborted) throw new ServiceNowError('Iteration aborted', 'ABORTED');
      const remaining = hardLimit !== undefined ? hardLimit - yielded : pageSize;
      if (remaining <= 0) return;
      const batchSize = Math.min(pageSize, remaining);
      const page = mode === 'keyset'
        ? await this.queryPage({ ...params, limit: batchSize, offset: undefined, mode: 'keyset', cursor, noCount })
        : await this.queryPage({ ...params, limit: batchSize, offset, mode: 'offset', noCount });
      noCount = true;
      for (const rec of page.records) {
        yield rec;
        yielded++;
        if (hardLimit !== undefined && yielded >= hardLimit) return;
      }
      if (page.records.length < batchSize || page.records.length === 0) return; // last page
      if (mode === 'keyset') {
        if (!page.nextCursor) return;
        cursor = page.nextCursor;
      } else {
        offset += page.records.length;
      }
    }
  }

  /** Collect every matching record into an array (uses iterateRecords). */
  async getAllRecords(params: QueryRecordsParams, pageSizeOrOptions: number | IterateRecordsOptions = 1000): Promise<ServiceNowRecord[]> {
    const all: ServiceNowRecord[] = [];
    for await (const rec of this.iterateRecords(params, pageSizeOrOptions)) all.push(rec);
    return all;
  }

  /**
   * Get one record. The third argument is a field list (as before) or read options such as
   * `{ fields, displayValue: 'all' }`.
   */
  async getRecord(table: string, sysId: string, fieldsOrOptions?: string | TableReadOptions): Promise<ServiceNowRecord> {
    validateTableName(table);
    validateSysId(sysId);
    await this.authenticate();

    const opts: TableReadOptions = typeof fieldsOrOptions === 'string' ? { fields: fieldsOrOptions } : (fieldsOrOptions ?? {});
    const queryParams = tableParams(opts);

    const url = `${this.baseUrl}/api/now/table/${table}/${sysId}?${queryParams.toString()}`;
    logger.info(`Getting record from ${table}: ${sysId}`);

    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord>>(url);
      return response.result;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get record: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async getUser(userIdentifier: string): Promise<ServiceNowRecord> {
    await this.authenticate();
    if (/^[0-9a-f]{32}$/i.test(userIdentifier)) return this.getRecord('sys_user', userIdentifier);
    const id = validateQueryValue(userIdentifier, 'user');
    const query = encodeURIComponent(`user_name=${id}^ORemail=${id}`);
    const url = `${this.baseUrl}/api/now/table/sys_user?sysparm_query=${query}&sysparm_limit=1&sysparm_exclude_reference_link=true`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      if (response.result.length === 0) throw new ServiceNowError(`User not found: ${userIdentifier}`, 'NOT_FOUND');
      return response.result[0];
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get user: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async getGroup(groupIdentifier: string): Promise<ServiceNowRecord> {
    await this.authenticate();
    const isSysId = /^[0-9a-f]{32}$/i.test(groupIdentifier);
    const query = encodeURIComponent(isSysId ? `sys_id=${groupIdentifier}` : `name=${validateQueryValue(groupIdentifier, 'group')}`);
    const url = `${this.baseUrl}/api/now/table/sys_user_group?sysparm_query=${query}&sysparm_limit=1&sysparm_exclude_reference_link=true`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      if (response.result.length === 0) throw new ServiceNowError(`Group not found: ${groupIdentifier}`, 'NOT_FOUND');
      return response.result[0];
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get group: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  // ─── Record history ────────────────────────────────────────────────────────

  /**
   * Who changed which field on one record, when, and from what to what (sys_audit), newest
   * first, plus work notes and comments (sys_journal_field) on the first page. Read-only.
   * The second argument is a sys_id or a record number such as INC0010062.
   *
   * @example
   * const h = await sn.getRecordHistory('incident', 'INC0010062', { field: 'priority' });
   * for (const c of h.changes) console.log(c.when, c.user, c.oldValue, '->', c.newValue);
   */
  async getRecordHistory(table: string, sysIdOrNumber: string, opts: RecordHistoryOptions = {}): Promise<RecordHistory> {
    validateTableName(table);
    const key = String(sysIdOrNumber ?? '').trim();
    if (!key) throw new ServiceNowError('A sys_id or record number is required', 'VALIDATION_ERROR');
    const plain = (v: string, label: string, re: RegExp): string => {
      if (!re.test(v)) throw new ServiceNowError(`Invalid ${label}: "${v.slice(0, 60)}"`, 'VALIDATION_ERROR');
      return v;
    };
    const field = opts.field ? plain(opts.field, 'field', /^[a-zA-Z_][a-zA-Z0-9_]*$/) : undefined;
    const user = opts.user ? plain(opts.user, 'user', /^[^^=\s][^^]{0,99}$/) : undefined;
    const since = opts.since ? plain(opts.since, 'since (use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS)', /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/) : undefined;
    const int = (v: number | undefined, def: number, min: number, max: number): number =>
      v === undefined || !Number.isFinite(Number(v)) ? def : Math.min(Math.max(Math.floor(Number(v)), min), max);
    const limit = int(opts.limit, 50, 1, 200);
    const offset = int(opts.offset, 0, 0, 1_000_000);

    let sysId: string;
    let number: string | undefined;
    if (/^[0-9a-f]{32}$/i.test(key)) {
      sysId = key.toLowerCase();
    } else {
      plain(key, 'record number', /^[A-Za-z0-9_.-]{1,40}$/);
      const found = await this.queryRecords({ table, query: `number=${key}`, fields: 'sys_id,number', limit: 1, noCount: true });
      const rec = found.records[0];
      if (!rec) throw new ServiceNowError(`No ${table} record with number ${key}`, 'NOT_FOUND');
      sysId = String((rec as any).sys_id?.value ?? (rec as any).sys_id);
      number = String((rec as any).number?.value ?? (rec as any).number ?? key);
    }

    const filters = [`documentkey=${sysId}`, `tablename=${table}`];
    if (field) filters.push(`fieldname=${field}`);
    if (user) filters.push(`sys_created_by=${user}`);
    if (since) filters.push(`sys_created_on>=${since}`);
    const audit = await this.queryRecords({
      table: 'sys_audit',
      query: `${filters.join('^')}^ORDERBYDESCsys_created_on^ORDERBYDESCrecord_checkpoint`,
      fields: 'fieldname,oldvalue,newvalue,user,sys_created_by,sys_created_on,reason,record_checkpoint',
      limit,
      offset,
    });
    const s = (v: unknown): string => String(v && typeof v === 'object' && 'value' in (v as object) ? (v as { value: unknown }).value ?? '' : v ?? '');
    const changes: RecordHistoryChange[] = audit.records.map((r) => {
      const change: RecordHistoryChange = {
        when: s(r.sys_created_on),
        user: s(r.user) || s(r.sys_created_by),
        field: s(r.fieldname),
        oldValue: s(r.oldvalue),
        newValue: s(r.newvalue),
      };
      if (s(r.reason)) change.reason = s(r.reason);
      const update = Number(s(r.record_checkpoint));
      if (s(r.record_checkpoint) && Number.isFinite(update)) change.update = update;
      return change;
    });

    const out: RecordHistory = { table, sysId, ...(number ? { number } : {}), count: changes.length, ...(audit.total !== undefined ? { total: audit.total } : {}), offset, limit, changes };
    const more = audit.total !== undefined ? offset + changes.length < audit.total : changes.length === limit;
    if (more) out.nextOffset = offset + changes.length;

    const journalFields = ['work_notes', 'comments', 'comments_and_work_notes'];
    if (opts.includeJournal !== false && offset === 0 && (!field || journalFields.includes(field))) {
      const jFilters = [`element_id=${sysId}`, field && field !== 'comments_and_work_notes' ? `element=${field}` : 'elementINwork_notes,comments'];
      if (user) jFilters.push(`sys_created_by=${user}`);
      if (since) jFilters.push(`sys_created_on>=${since}`);
      try {
        const j = await this.queryRecords({
          table: 'sys_journal_field',
          query: `${jFilters.join('^')}^ORDERBYDESCsys_created_on`,
          fields: 'element,value,sys_created_by,sys_created_on',
          limit: 50,
          noCount: true,
        });
        out.journal = j.records.map((e): RecordJournalEntry => ({ when: s(e.sys_created_on), user: s(e.sys_created_by), field: s(e.element), text: s(e.value) }));
      } catch {
        // Journal entries are extra. An account that cannot read sys_journal_field still gets the audit rows.
      }
    }
    return out;
  }

  // ─── CMDB ──────────────────────────────────────────────────────────────────

  async searchCmdbCi(query?: string, limit: number = 10): Promise<QueryRecordsResponse> {
    await this.authenticate();
    const queryParams = new URLSearchParams();
    if (query) queryParams.set('sysparm_query', query);
    queryParams.set('sysparm_limit', Math.min(limit, 100).toString());
    queryParams.set('sysparm_exclude_reference_link', 'true');
    const url = `${this.baseUrl}/api/now/table/cmdb_ci?${queryParams.toString()}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      return { count: response.result.length, records: response.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to search CMDB CIs: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async getCmdbCi(ciSysId: string, fields?: string): Promise<ServiceNowRecord> {
    return this.getRecord('cmdb_ci', ciSysId, fields);
  }

  async listRelationships(ciSysId: string): Promise<{ count: number; relationships: ServiceNowRecord[] }> {
    validateSysId(ciSysId);
    await this.authenticate();
    const query = encodeURIComponent(`parent=${ciSysId}^ORchild=${ciSysId}`);
    const url = `${this.baseUrl}/api/now/table/cmdb_rel_ci?sysparm_query=${query}&sysparm_exclude_reference_link=true`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      return { count: response.result.length, relationships: response.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to list relationships: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async cmdbHealthDashboard(): Promise<any> {
    await this.authenticate();
    try {
      const serversUrl = `${this.baseUrl}/api/now/table/cmdb_ci_server?sysparm_fields=sys_id,ip_address,os,serial_number&sysparm_exclude_reference_link=true`;
      const serversResponse = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(serversUrl);
      const servers = serversResponse.result;
      const serversWithIp = servers.filter(s => s.ip_address).length;
      const serversWithOs = servers.filter(s => s.os).length;
      const serversWithSerial = servers.filter(s => s.serial_number).length;

      const networkUrl = `${this.baseUrl}/api/now/table/cmdb_ci_network_adapter?sysparm_fields=sys_id,ip_address,mac_address&sysparm_limit=100&sysparm_exclude_reference_link=true`;
      const networkResponse = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(networkUrl);
      const network = networkResponse.result;
      const networkWithIp = network.filter(n => n.ip_address).length;
      const networkWithMac = network.filter(n => n.mac_address).length;

      return {
        server_metrics: {
          total: servers.length, with_ip: serversWithIp, with_os: serversWithOs, with_serial: serversWithSerial,
          ip_completeness: servers.length > 0 ? ((serversWithIp / servers.length) * 100).toFixed(2) : '0',
          os_completeness: servers.length > 0 ? ((serversWithOs / servers.length) * 100).toFixed(2) : '0',
        },
        network_metrics: {
          total: network.length, with_ip: networkWithIp, with_mac: networkWithMac,
          ip_completeness: network.length > 0 ? ((networkWithIp / network.length) * 100).toFixed(2) : '0',
          mac_completeness: network.length > 0 ? ((networkWithMac / network.length) * 100).toFixed(2) : '0',
        },
      };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get CMDB health: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async serviceMappingSummary(serviceSysId: string): Promise<any> {
    validateSysId(serviceSysId);
    await this.authenticate();
    try {
      const serviceUrl = `${this.baseUrl}/api/now/table/cmdb_ci_service/${serviceSysId}?sysparm_exclude_reference_link=true`;
      const serviceResponse = await this.request<ServiceNowApiResponse<ServiceNowRecord>>(serviceUrl);
      const relatedUrl = `${this.baseUrl}/api/now/table/cmdb_rel_ci?sysparm_query=${encodeURIComponent(`parent=${serviceSysId}^ORchild=${serviceSysId}`)}&sysparm_exclude_reference_link=true`;
      const relatedResponse = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(relatedUrl);
      return { service: serviceResponse.result, related_cis_count: relatedResponse.result.length, related_cis: relatedResponse.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get service mapping: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  // ─── ITOM ──────────────────────────────────────────────────────────────────

  async listDiscoverySchedules(activeOnly: boolean = false): Promise<{ count: number; schedules: ServiceNowRecord[] }> {
    await this.authenticate();
    const query = activeOnly ? 'active=true' : '';
    const url = `${this.baseUrl}/api/now/table/discovery_schedule${query ? '?sysparm_query=' + query : ''}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      return { count: response.result.length, schedules: response.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to list discovery schedules: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async listMidServers(activeOnly: boolean = false): Promise<{ count: number; mid_servers: ServiceNowRecord[] }> {
    await this.authenticate();
    const query = activeOnly ? 'status=Up' : '';
    const url = `${this.baseUrl}/api/now/table/ecc_agent${query ? '?sysparm_query=' + query : ''}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      return { count: response.result.length, mid_servers: response.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to list MID servers: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async listActiveEvents(query?: string, limit: number = 10): Promise<QueryRecordsResponse> {
    await this.authenticate();
    const queryParams = new URLSearchParams();
    if (query) queryParams.set('sysparm_query', query);
    queryParams.set('sysparm_limit', limit.toString());
    queryParams.set('sysparm_exclude_reference_link', 'true');
    const url = `${this.baseUrl}/api/now/table/em_event?${queryParams.toString()}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord[]>>(url);
      return { count: response.result.length, records: response.result };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to list events: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  // ─── CRUD ──────────────────────────────────────────────────────────────────

  async createRecord(table: string, data: Record<string, any>, options?: TableWriteOptions): Promise<ServiceNowRecord> {
    validateTableName(table);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/table/${table}${writeQuery(options)}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord>>(url, { method: 'POST', body: JSON.stringify(data) });
      return response.result;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to create record in ${table}: ${error instanceof Error ? error.message : 'Unknown error'}`, 'CREATE_FAILED');
    }
  }

  async updateRecord(table: string, sysId: string, data: Record<string, any>, options?: TableWriteOptions): Promise<ServiceNowRecord> {
    validateTableName(table);
    validateSysId(sysId);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/table/${table}/${sysId}${writeQuery(options)}`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord>>(url, { method: 'PATCH', body: JSON.stringify(data) });
      return response.result;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to update record ${sysId} in ${table}: ${error instanceof Error ? error.message : 'Unknown error'}`, 'UPDATE_FAILED');
    }
  }

  async deleteRecord(table: string, sysId: string): Promise<void> {
    validateTableName(table);
    validateSysId(sysId);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/table/${table}/${sysId}`;
    try {
      await this.request<void>(url, { method: 'DELETE' });
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to delete record ${sysId} from ${table}: ${error instanceof Error ? error.message : 'Unknown error'}`, 'DELETE_FAILED');
    }
  }

  async createChangeRequest(params: any): Promise<ServiceNowRecord> {
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/table/change_request`;
    try {
      const response = await this.request<ServiceNowApiResponse<ServiceNowRecord>>(url, { method: 'POST', body: JSON.stringify(params) });
      return response.result;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to create change request: ${error instanceof Error ? error.message : 'Unknown error'}`, 'CREATE_FAILED');
    }
  }

  // ─── Advanced ──────────────────────────────────────────────────────────────

  async callNowAssist(endpoint: string, payload: Record<string, any>): Promise<any> {
    await this.authenticate();
    const url = `${this.baseUrl}${endpoint}`;
    try {
      return await this.request<any>(url, { method: 'POST', body: JSON.stringify(payload) });
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Now Assist call failed: ${error instanceof Error ? error.message : 'Unknown error'}`, 'NOW_ASSIST_ERROR');
    }
  }

  /**
   * Run an aggregate (stats) query.
   * @param aggregate One of `COUNT`, or `AVG:field` / `SUM:field` / `MIN:field` / `MAX:field`.
   *                  COUNT and a metric can be combined by passing e.g. `COUNT,AVG:duration`.
   * @param groupBy   Field(s) to group by: comma-separated for multiple groupings. Pass '' for no grouping.
   * @param opts      Optional `having` clause: `COUNT>5` or `AVG:duration>=100`, or ServiceNow's own
   *                  `aggregate^field^operator^value` form.
   */
  async runAggregateQuery(
    table: string,
    groupBy: string,
    aggregate: string = 'COUNT',
    query?: string,
    opts?: { having?: string }
  ): Promise<any> {
    validateTableName(table);
    await this.authenticate();
    const params = new URLSearchParams();
    if (groupBy) params.set('sysparm_group_by', groupBy);
    if (query) params.set('sysparm_query', query);
    if (opts?.having) params.set('sysparm_having', havingClause(opts.having));

    // Parse the requested aggregate(s) into the matching stats params.
    const fieldBuckets: Record<string, string[]> = { avg: [], sum: [], min: [], max: [] };
    let wantCount = false;
    for (const part of aggregate.split(',').map((p) => p.trim()).filter(Boolean)) {
      const [fnRaw, field] = part.split(':').map((s) => s.trim());
      const fn = fnRaw.toLowerCase();
      if (fn === 'count') { wantCount = true; continue; }
      if (field && fn in fieldBuckets) { fieldBuckets[fn].push(field); continue; }
      // Unknown spec: default to count so the call still returns something useful.
      wantCount = true;
    }
    if (wantCount || (!fieldBuckets.avg.length && !fieldBuckets.sum.length && !fieldBuckets.min.length && !fieldBuckets.max.length)) {
      params.set('sysparm_count', 'true');
    }
    if (fieldBuckets.avg.length) params.set('sysparm_avg_fields', fieldBuckets.avg.join(','));
    if (fieldBuckets.sum.length) params.set('sysparm_sum_fields', fieldBuckets.sum.join(','));
    if (fieldBuckets.min.length) params.set('sysparm_min_fields', fieldBuckets.min.join(','));
    if (fieldBuckets.max.length) params.set('sysparm_max_fields', fieldBuckets.max.join(','));

    const url = `${this.baseUrl}/api/now/stats/${table}?${params.toString()}`;
    try {
      const response = await this.request<any>(url);
      return response.result;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Aggregate query failed: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  /** Return the number of records matching an (optional) encoded query: a single lightweight stats call. */
  async getRecordCount(table: string, query?: string): Promise<number> {
    validateTableName(table);
    await this.authenticate();
    const params = new URLSearchParams();
    params.set('sysparm_count', 'true');
    if (query) params.set('sysparm_query', query);
    const url = `${this.baseUrl}/api/now/stats/${table}?${params.toString()}`;
    try {
      const response = await this.request<any>(url);
      const stats = response.result?.stats ?? response.result;
      const count = Number(stats?.count ?? 0);
      return Number.isFinite(count) ? count : 0;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Count query failed: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  async naturalLanguageSearch(query: string, limit: number = 10): Promise<any> {
    const searchQuery = `short_descriptionLIKE${query}^ORdescriptionLIKE${query}`;
    return this.queryRecords({ table: 'incident', query: searchQuery, limit });
  }

  async uploadAttachment(
    table: string, recordSysId: string, fileName: string, contentType: string, contentBase64: string
  ): Promise<any> {
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/attachment/file?table_name=${encodeURIComponent(table)}&table_sys_id=${encodeURIComponent(recordSysId)}&file_name=${encodeURIComponent(fileName)}`;
    try {
      const binary = bytesFromBase64(contentBase64);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'Authorization': this.getAuthHeader(), 'Accept': 'application/json' },
        body: binary as unknown as BodyInit,
      });
      if (!response.ok) {
        const errorText = await response.text();
        let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
        try { const j = JSON.parse(errorText); if (j.error?.message) errorMessage = j.error.message; } catch { /* */ }
        throw new ServiceNowError(errorMessage, 'ATTACHMENT_UPLOAD_FAILED');
      }
      const data = await response.json() as any;
      return data.result ?? data;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to upload attachment: ${error instanceof Error ? error.message : 'Unknown error'}`, 'ATTACHMENT_UPLOAD_FAILED');
    }
  }

  /** List attachment metadata for a record. */
  async listAttachments(table: string, recordSysId: string): Promise<AttachmentMeta[]> {
    validateTableName(table);
    validateSysId(recordSysId);
    await this.authenticate();
    const query = `table_name=${table}^table_sys_id=${recordSysId}`;
    const url = `${this.baseUrl}/api/now/attachment?sysparm_query=${encodeURIComponent(query)}&sysparm_limit=1000`;
    try {
      const response = await this.request<ServiceNowApiResponse<AttachmentMeta[]>>(url);
      return response.result || [];
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to list attachments: ${error instanceof Error ? error.message : 'Unknown error'}`, 'ATTACHMENT_LIST_FAILED');
    }
  }

  /** Download an attachment's bytes as base64 (with its metadata). */
  async getAttachment(attachmentSysId: string): Promise<{ meta: AttachmentMeta; contentBase64: string }> {
    validateSysId(attachmentSysId);
    await this.authenticate();
    const metaUrl = `${this.baseUrl}/api/now/attachment/${attachmentSysId}`;
    const fileUrl = `${this.baseUrl}/api/now/attachment/${attachmentSysId}/file`;
    try {
      const metaResp = await this.request<ServiceNowApiResponse<AttachmentMeta>>(metaUrl);
      const fileResp = await fetch(fileUrl, {
        headers: { 'Authorization': this.getAuthHeader(), 'Accept': '*/*' },
      });
      if (!fileResp.ok) throw new ServiceNowError(`HTTP ${fileResp.status}: ${fileResp.statusText}`, 'ATTACHMENT_DOWNLOAD_FAILED');
      const bytes = new Uint8Array(await fileResp.arrayBuffer());
      return { meta: metaResp.result, contentBase64: base64FromBytes(bytes) };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to download attachment: ${error instanceof Error ? error.message : 'Unknown error'}`, 'ATTACHMENT_DOWNLOAD_FAILED');
    }
  }

  /** Delete an attachment by sys_id. */
  async deleteAttachment(attachmentSysId: string): Promise<void> {
    validateSysId(attachmentSysId);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/attachment/${attachmentSysId}`;
    try {
      await this.request<void>(url, { method: 'DELETE' });
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to delete attachment: ${error instanceof Error ? error.message : 'Unknown error'}`, 'ATTACHMENT_DELETE_FAILED');
    }
  }

  // ─── Import Sets ───────────────────────────────────────────────────────────

  /**
   * Insert a row into an import set staging table, running the configured
   * transform map synchronously and returning the transform result.
   */
  async insertImportSetRow(stagingTable: string, data: Record<string, unknown>): Promise<ImportSetResult> {
    validateTableName(stagingTable);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/import/${stagingTable}`;
    try {
      const response = await this.request<ImportSetResult>(url, { method: 'POST', body: JSON.stringify(data) });
      return response;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to insert import set row: ${error instanceof Error ? error.message : 'Unknown error'}`, 'IMPORT_FAILED');
    }
  }

  /** Get the status/details of an import set by number or sys_id. */
  async getImportSetStatus(stagingTable: string, importSetSysId: string): Promise<ImportSetResult> {
    validateTableName(stagingTable);
    validateSysId(importSetSysId);
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/import/${stagingTable}/${importSetSysId}`;
    try {
      return await this.request<ImportSetResult>(url);
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get import set status: ${error instanceof Error ? error.message : 'Unknown error'}`, 'IMPORT_FAILED');
    }
  }

  // ─── Instance Metadata ───────────────────────────────────────────────────────

  /** Return basic instance version/build metadata from sys_properties. */
  async getInstanceStats(): Promise<InstanceStats> {
    await this.authenticate();
    const names = ['glide.war', 'glide.buildname', 'glide.buildtag', 'glide.builddate', 'glide.system.hostname'];
    const query = names.map((n) => `name=${n}`).join('^OR');
    const url = `${this.baseUrl}/api/now/table/sys_properties?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=name,value&sysparm_limit=50`;
    try {
      const response = await this.request<ServiceNowApiResponse<Array<{ name: string; value: string }>>>(url);
      const map: Record<string, string> = {};
      for (const row of response.result || []) map[row.name] = row.value;
      return {
        instanceUrl: this.baseUrl,
        version: map['glide.war'] || null,
        buildName: map['glide.buildname'] || null,
        buildTag: map['glide.buildtag'] || null,
        buildDate: map['glide.builddate'] || null,
        nodeName: map['glide.system.hostname'] || null,
      };
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw failure(error, `Failed to get instance stats: ${error instanceof Error ? error.message : 'Unknown error'}`, 'QUERY_FAILED');
    }
  }

  // ─── Batch API ─────────────────────────────────────────────────────────────

  /**
   * Execute multiple REST API calls in a single round-trip.
   * Uses ServiceNow's /api/now/v1/batch endpoint for 56-66% fewer network calls.
   *
   * @example
   * const results = await client.batch([
   *   { method: 'GET', url: '/api/now/table/incident?sysparm_limit=5' },
   *   { method: 'GET', url: '/api/now/stats/incident?sysparm_count=true' },
   * ]);
   */
  async batch(requests: BatchRequestItem[]): Promise<BatchResponseItem[]> {
    await this.authenticate();
    const url = `${this.baseUrl}/api/now/v1/batch`;

    // ServiceNow caps batches at 50 operations, so larger sets are sent in chunks.
    const chunks: BatchRequestItem[][] = [];
    for (let i = 0; i < requests.length; i += BATCH_MAX_REQUESTS) chunks.push(requests.slice(i, i + BATCH_MAX_REQUESTS));
    if (chunks.length === 0) chunks.push([]); // let buildBatchPayload report the empty batch
    if (chunks.length > 1) logger.info(`Splitting ${requests.length} operations into batches of ${BATCH_MAX_REQUESTS}`);

    const all: BatchResponseItem[] = [];
    try {
      for (let c = 0; c < chunks.length; c++) {
        const offset = c * BATCH_MAX_REQUESTS;
        // Give every sub-request a stable id so results line up with the input across chunks.
        const withIds = chunks[c].map((r, i) => ({ ...r, id: r.id || `req_${offset + i}` }));
        const payload = buildBatchPayload(withIds, `nowaikit_${Date.now()}_${c}`);
        logger.info(`Executing batch request with ${withIds.length} operations`);
        const response = await this.request<any>(url, { method: 'POST', body: JSON.stringify(payload) });
        const parsed = parseBatchResponse(response);
        // ServiceNow may return sub-responses in any order; put them back in request order.
        const byId = new Map(parsed.map((p) => [p.id, p]));
        for (const r of withIds) {
          all.push(byId.get(r.id) ?? { id: r.id, status_code: 0, body: null, error: 'No response for this request' });
        }
      }
      return all;
    } catch (error) {
      if (error instanceof ServiceNowError) throw error;
      throw new ServiceNowError(
        `Batch request failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'API_ERROR'
      );
    }
  }

  /**
   * Alias for batch(): matches the MCP tool naming convention.
   */
  async batchRequest(operations: Array<{ id: string; method: string; url: string; body?: any }>): Promise<any> {
    const requests: BatchRequestItem[] = operations.map(op => ({
      id: op.id,
      method: op.method.toUpperCase() as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: op.url,
      body: op.body,
    }));

    const results = await this.batch(requests);
    return {
      batch_id: `nowaikit_${Date.now()}`,
      total: operations.length,
      results: results.map((r, i) => ({
        id: operations[i].id,
        status_code: r.status_code,
        body: r.body,
        ...(r.error ? { error: r.error } : {}),
      })),
    };
  }

  /**
   * Run a server-side script and return its result.
   *
   * ServiceNow has no REST endpoint for background scripts, so this works the same way the
   * NowAIKit MCP server does:
   * 1. If `scriptExecEndpoint` (or SCRIPT_EXEC_ENDPOINT) points at a Scripted REST API you have
   *    installed, the script is posted there.
   * 2. Otherwise it runs as a one-time scheduled job (sysauto_script) created through the Table API.
   *    The job writes its result to a temporary system property, then deletes itself. The SDK
   *    polls for the property, reads it and deletes it. This path runs in the global scope and
   *    needs write access to sysauto_script and sys_properties (admin in practice).
   *
   * The script is wrapped in a function, so a `return` statement becomes the result.
   */
  async executeScript(script: string, scope?: string, options: ExecuteScriptOptions = {}): Promise<ScriptExecResult> {
    if (!script || !script.trim()) throw new ServiceNowError('script is required', 'INVALID_REQUEST');
    await this.authenticate();
    const scopeName = scope || 'global';
    const endpoint = this.scriptExecEndpoint
      ?? (typeof process !== 'undefined' ? process.env?.SCRIPT_EXEC_ENDPOINT : undefined);

    if (endpoint) {
      logger.info('Executing server-side script via the script exec endpoint');
      const url = `${this.baseUrl}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
      const response = await this.request<any>(url, { method: 'POST', body: JSON.stringify({ script, scope: scopeName }) });
      const result = response && response.result !== undefined ? response.result : response;
      return { status: 200, ok: true, result, error: null, output: result, scope: scopeName, via: 'endpoint' };
    }

    logger.info('Executing server-side script via a one-time scheduled job');
    return this.executeViaScheduledJob(script, scopeName, options);
  }

  private async executeViaScheduledJob(script: string, scope: string, options: ExecuteScriptOptions): Promise<ScriptExecResult> {
    const runId = `nwk_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
    const jobName = `NowAIKit exec ${runId}`;
    const pref = `nowaikit.exec.${runId}`;
    // The result travels in a user preference of the person who runs the script. Not in a system property:
    // adding or deleting one clears the cache on every node and lands in the current update set.
    const wrapper =
      `var __r, __e = null;\n` +
      `try { __r = (function(){\n${script}\n})(); } catch (e) { __e = '' + e; }\n` +
      `var __j = new GlideRecord('sysauto_script'); var __has = __j.get('name', ${JSON.stringify(jobName)});\n` +
      `try {\n` +
      `  var __v = JSON.stringify({ ok: __e === null, result: (__r === undefined ? null : __r), error: __e });\n` +
      `  if (__v.length > ${MAX_SCRIPT_RESULT}) __v = JSON.stringify({ ok: false, result: null, error: 'The script ran, but its result is too long to return (' + __v.length + ' characters, the limit is ${MAX_SCRIPT_RESULT}). Return less, for example a count or the first rows.' });\n` +
      `  var __u = new GlideRecord('sys_user'); var __owner = (__has && __u.get('user_name', '' + __j.sys_created_by)) ? '' + __u.sys_id : gs.getUserID();\n` +
      `  var __p = new GlideRecord('sys_user_preference'); __p.initialize(); __p.name = ${JSON.stringify(pref)}; __p.user = __owner; __p.type = 'string'; __p.value = __v; __p.insert();\n` +
      `} catch (ig) {}\n` +
      `try { if (__has) { __j.active = false; __j.deleteRecord(); } } catch (ig) {}\n`;
    const nowGmt = new Date().toISOString().replace('T', ' ').slice(0, 19);

    let jobSysId: string | undefined;
    try {
      const job = await this.createRecord('sysauto_script', {
        name: jobName, script: wrapper, active: 'true', run_type: 'once', run_start: nowGmt, next_action: nowGmt,
      });
      jobSysId = typeof job?.sys_id === 'string' ? job.sys_id : undefined;
    } catch (e) {
      throw new ServiceNowError(
        'Running a server script needs to create a one-time scheduled job (sysauto_script), but that ' +
        `write was rejected: ${e instanceof Error ? e.message : String(e)}. ` +
        'Use the Table API for data changes, run the script in ServiceNow (Scripts - Background), ' +
        'or install a Scripted REST API for scripts and set scriptExecEndpoint.',
        'SCRIPT_EXEC_UNAVAILABLE',
      );
    }

    const timeoutMs = options.timeoutMs ?? 90_000;
    const pollMs = options.pollIntervalMs ?? 3000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      const res = await this.queryRecords({ table: 'sys_user_preference', query: `name=${pref}`, fields: 'sys_id,value', limit: 1 });
      if (res.count > 0) {
        const rec = res.records[0];
        try { await this.deleteRecord('sys_user_preference', String(rec.sys_id)); } catch { /* leave it */ }
        let parsed: { ok?: boolean; result?: unknown; error?: string | null };
        try { parsed = JSON.parse(String(rec.value)); } catch { parsed = { ok: true, result: rec.value }; }
        const ok = parsed.ok !== false;
        const result = parsed.result ?? null;
        return { status: 200, ok, result, error: parsed.error ?? null, output: result, scope, via: 'scheduled-job' };
      }
    }
    throw new ServiceNowError(
      `Script was scheduled (sysauto_script "${jobName}"${jobSysId ? ' ' + jobSysId : ''}) but did not report a ` +
      `result within ${Math.round(timeoutMs / 1000)}s. The scheduler may be busy or instance hardening blocked it. ` +
      'Check the job and system log on the instance.',
      'SCRIPT_EXEC_TIMEOUT',
    );
  }
}
