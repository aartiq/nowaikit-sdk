// Now Assist helpers.
//
// ServiceNow has no public REST API for running Now Assist skills or for Now Assist
// conversations. Earlier versions of this module called /api/now/now_assist/* endpoints,
// which don't exist. This version works the way the NowAIKit MCP server does:
// - skills are read from sn_nowassist_skill_config (and sys_one_extend_capability),
// - a skill runs through the server-side sn_one_extend.OneExtendUtil.execute() API,
//   using ServiceNowClient.executeScript(),
// - AI Search runs through the AI Search Assist API (POST /api/now/aisa/search).

import type { ServiceNowClient } from './client.js';
import type { ServiceNowRecord } from './types.js';
import { ServiceNowError } from './errors.js';
import { validateSysId } from './helpers.js';

const SKILL_TABLE = 'sn_nowassist_skill_config';
const CAPABILITY_TABLE = 'sys_one_extend_capability';

export interface NowAssistSkillList {
  count: number;
  skills: ServiceNowRecord[];
}

export interface NowAssistSkillRun {
  skill_name: string;
  capability_id: string;
  skill_config_id?: string;
  /** Status ServiceNow reported for the skill, for example "success" or "error". */
  status: string | null;
  /** The skill-level error ServiceNow reported (for example an input the prompt could not use). */
  error: string | null;
  /** The model output when ServiceNow returns one, otherwise the parsed response. */
  result: unknown;
  /** The raw OneExtendUtil.execute() response. */
  raw: unknown;
}

export interface AiSearchResult {
  search_application: string;
  count: number;
  results: Array<{ sys_id: string; table: string; title: string; text: string; fields: Record<string, unknown> }>;
}

function refValue(v: unknown): string {
  if (v && typeof v === 'object' && 'value' in v) return String((v as { value: unknown }).value ?? '');
  return String(v ?? '');
}

async function withSkillPlugin<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ServiceNowError && /Invalid table/i.test(e.message)) {
      throw new ServiceNowError("This needs the Now Assist (sn_nowassist) plugin, which isn't active on this instance.", 'PLUGIN_NOT_ACTIVE');
    }
    throw e;
  }
}

const stripHighlight = (v: unknown) => (typeof v === 'string' ? v.replace(/<\/?highlight>/g, '') : String(v ?? ''));

/**
 * Client for Now Assist skills and AI Search.
 */
export class NowAssistClient {
  constructor(private client: ServiceNowClient) {}

  /**
   * List Now Assist skills (sn_nowassist_skill_config), optionally active-only.
   * Returns `{ count, skills }`.
   */
  async listSkills(active?: boolean, options: { query?: string; limit?: number } = {}): Promise<NowAssistSkillList> {
    const parts: string[] = [];
    if (active !== undefined) parts.push(`active=${active}`);
    if (options.query) parts.push(options.query);
    const resp = await withSkillPlugin(() => this.client.queryRecords({
      table: SKILL_TABLE,
      query: parts.length ? parts.join('^') : undefined,
      limit: options.limit ?? 25,
      fields: 'sys_id,name,description,active,state,skill_family,skill_table,skill_id,sys_updated_on',
    }));
    return { count: resp.count, skills: resp.records };
  }

  /** Get one skill config record by sys_id. */
  async getSkill(skillSysId: string): Promise<ServiceNowRecord> {
    validateSysId(skillSysId);
    return withSkillPlugin(() => this.client.getRecord(SKILL_TABLE, skillSysId));
  }

  /** Resolve a skill config sys_id (or a OneExtend capability sys_id) to the ids OneExtend needs. */
  private async resolveSkillIds(id: string): Promise<{ name: string; capabilityId: string; skillConfigId?: string }> {
    validateSysId(id);
    const byConfig = await withSkillPlugin(() => this.client.queryRecords({
      table: SKILL_TABLE,
      query: `sys_id=${id}^ORskill_id=${id}`,
      limit: 1,
      fields: 'sys_id,name,skill_table,skill_id',
    }));
    if (byConfig.count) {
      const cfg = byConfig.records[0];
      const table = refValue(cfg.skill_table);
      if (table && table !== CAPABILITY_TABLE) {
        throw new ServiceNowError(
          `Skill "${String(cfg.name)}" is backed by ${table}, not a OneExtend capability, so it can't be run directly. ` +
          'Run it from where it is used (Now Assist panel, Virtual Agent or AI Agent Studio).',
          'NOT_SUPPORTED',
        );
      }
      return { name: String(cfg.name), capabilityId: refValue(cfg.skill_id), skillConfigId: String(cfg.sys_id) };
    }
    const cap = await this.client.queryRecords({ table: CAPABILITY_TABLE, query: `sys_id=${id}`, limit: 1, fields: 'sys_id,name' });
    if (!cap.count) throw new ServiceNowError(`Now Assist skill not found: ${id}`, 'NOT_FOUND');
    return { name: String(cap.records[0].name), capabilityId: id };
  }

  /**
   * Run a Now Assist skill with the given input.
   *
   * `skillSysId` is a sn_nowassist_skill_config sys_id or a sys_one_extend_capability sys_id.
   * The skill runs through sn_one_extend.OneExtendUtil.execute() as a server script
   * (see ServiceNowClient.executeScript), so the account needs the rights that path needs.
   */
  async executeSkill(skillSysId: string, input: Record<string, unknown>): Promise<NowAssistSkillRun> {
    const ids = await this.resolveSkillIds(skillSysId);
    const request = {
      executionRequests: [{
        payload: input,
        capabilityId: ids.capabilityId,
        ...(ids.skillConfigId ? { meta: { skillConfigId: ids.skillConfigId } } : {}),
      }],
      mode: 'sync',
    };
    const script =
      `var res = sn_one_extend.OneExtendUtil.execute(${JSON.stringify(request)});\n` +
      'return JSON.parse(JSON.stringify(res));';
    const exec = await this.client.executeScript(script);
    if (!exec.ok) throw new ServiceNowError(`Skill execution failed: ${exec.error}`, 'NOW_ASSIST_ERROR');

    const raw = exec.result as any;
    const capResult = raw?.capabilities?.[ids.capabilityId];
    const response = capResult?.response;
    let output: any = response;
    if (typeof response?.result === 'string') {
      try { output = JSON.parse(response.result); } catch { output = response.result; }
    }
    return {
      skill_name: ids.name,
      capability_id: ids.capabilityId,
      skill_config_id: ids.skillConfigId,
      status: capResult?.status ?? raw?.status ?? null,
      error: capResult?.error ? String(capResult.error) : null,
      result: output?.model_output ?? output?.modelOutput ?? output ?? raw,
      raw,
    };
  }

  /**
   * Search with AI Search (AI Search Assist API, POST /api/now/aisa/search).
   * `searchApp` is a sys_search_context_config name or sys_id. The default is the
   * Service Portal default search application, or the first AI Search application found.
   */
  async aiSearch(term: string, options: { searchApp?: string; tables?: string[]; limit?: number } = {}): Promise<AiSearchResult> {
    if (!term) throw new ServiceNowError('term is required', 'INVALID_REQUEST');
    const empty = { count: 0, records: [] as ServiceNowRecord[] };
    const appQuery = options.searchApp
      ? (/^[0-9a-f]{32}$/i.test(options.searchApp) ? `sys_id=${options.searchApp}` : `name=${options.searchApp}`)
      : 'search_engine=ai_search^name=Service Portal Default Search Application';
    let apps = await this.client.queryRecords({ table: 'sys_search_context_config', query: appQuery, limit: 1, fields: 'sys_id,name' })
      .catch(() => empty);
    if (!apps.count && !options.searchApp) {
      apps = await this.client.queryRecords({ table: 'sys_search_context_config', query: 'search_engine=ai_search', limit: 1, fields: 'sys_id,name' })
        .catch(() => empty);
    }
    if (!apps.count) {
      throw new ServiceNowError(
        options.searchApp
          ? `Search application not found: ${options.searchApp}`
          : "This needs the AI Search plugin (com.glide.ais), which isn't active on this instance.",
        options.searchApp ? 'NOT_FOUND' : 'PLUGIN_NOT_ACTIVE',
      );
    }
    const app = apps.records[0];
    let resp: any;
    try {
      resp = await this.client.callNowAssist('/api/now/aisa/search', { searchContextConfigId: app.sys_id, searchTerm: term, rpSysId: 'nowaikit' });
    } catch (e) {
      if (e instanceof ServiceNowError && e.code === 'NOT_FOUND') {
        throw new ServiceNowError("This needs the AI Search Assist plugin (com.glide.ais.aisa), which isn't active on this instance.", 'PLUGIN_NOT_ACTIVE');
      }
      throw e;
    }
    let results: any[] = resp?.result?.search?.searchResults ?? [];
    if (options.tables?.length) {
      const wanted = new Set(options.tables);
      results = results.filter((r) => wanted.has(r.table));
    }
    const mapped = results.slice(0, options.limit ?? 10).map((r) => ({
      sys_id: String(r.sysId ?? ''),
      table: String(r.table ?? ''),
      title: stripHighlight(r.title),
      text: stripHighlight(r.text),
      fields: Object.fromEntries((r.columns ?? []).map((c: any) => [c.fieldName, c.displayValue || c.value])),
    }));
    return { search_application: String(app.name), count: mapped.length, results: mapped };
  }

  /**
   * @deprecated ServiceNow has no REST API for Now Assist conversations. Use the Virtual Agent
   * API, or talk to a ServiceNow AI agent over A2A with `sendAgentMessage` from
   * `nowaikit-sdk/action-fabric`. Always throws NOT_SUPPORTED.
   */
  async createConversation(_topic?: string): Promise<never> {
    throw conversationsUnsupported();
  }

  /**
   * @deprecated ServiceNow has no REST API for Now Assist conversations. Use the Virtual Agent
   * API, or `sendAgentMessage` from `nowaikit-sdk/action-fabric`. Always throws NOT_SUPPORTED.
   */
  async sendMessage(_conversationId: string, _message: string): Promise<never> {
    throw conversationsUnsupported();
  }
}

function conversationsUnsupported(): ServiceNowError {
  return new ServiceNowError(
    'Now Assist conversations have no REST API in ServiceNow, so this method was removed. ' +
    'To talk to a ServiceNow AI agent use sendAgentMessage() from nowaikit-sdk/action-fabric (A2A), ' +
    'or the Virtual Agent API for chat. To run a skill use executeSkill().',
    'NOT_SUPPORTED',
  );
}
