import type { BatchRequestItem, BatchResponseItem, BatchRestRequest, BatchHeader } from './types.js';
import { ServiceNowError } from './errors.js';
import { base64Encode, base64Decode } from './encoding.js';
import { withoutSecrets } from './secrets.js';

/** Maximum operations ServiceNow accepts in one Batch API call. */
export const BATCH_MAX_REQUESTS = 50;

const DEFAULT_HEADERS: BatchHeader[] = [
  { name: 'Content-Type', value: 'application/json' },
  { name: 'Accept', value: 'application/json' },
];

function toHeaderArray(headers: BatchRequestItem['headers']): BatchHeader[] {
  if (!headers) return DEFAULT_HEADERS.map((h) => ({ ...h }));
  const list = Array.isArray(headers)
    ? headers.map((h) => ({ name: String(h.name), value: String(h.value) }))
    : Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
  // Sub-requests without an Accept header get XML back, so keep the JSON defaults unless overridden.
  for (const d of DEFAULT_HEADERS) {
    if (!list.some((h) => h.name.toLowerCase() === d.name.toLowerCase())) list.push({ ...d });
  }
  return list;
}

/** Turn a full instance URL or a bare path into the relative URL the Batch API expects. */
function toRelativeUrl(url: string): string {
  const m = /^https?:\/\/[^/]+(\/.*)?$/i.exec(url);
  const path = m ? (m[1] || '/') : url;
  return path.startsWith('/') ? path : `/${path}`;
}

/**
 * Build a request body for ServiceNow's Batch API (POST /api/now/v1/batch).
 *
 * ServiceNow rejects the whole batch with 400 "The provided BatchRESTRequest was not formatted
 * correctly" unless: `batch_request_id` is set, each sub-request's `headers` is an array of
 * `{ name, value }`, and each `body` is Base64-encoded. This function handles all three. Pass
 * bodies as objects (they are JSON-encoded) or as strings.
 */
export function buildBatchPayload(
  requests: BatchRequestItem[],
  batchRequestId?: string
): { batch_request_id: string; rest_requests: BatchRestRequest[] } {
  if (requests.length === 0) {
    throw new ServiceNowError('Batch request must contain at least one request', 'VALIDATION_ERROR');
  }
  if (requests.length > BATCH_MAX_REQUESTS) {
    throw new ServiceNowError(`Batch request cannot exceed ${BATCH_MAX_REQUESTS} operations`, 'VALIDATION_ERROR');
  }

  const batchId = batchRequestId || `batch_${Date.now()}`;

  return {
    batch_request_id: batchId,
    rest_requests: requests.map((req, idx) => {
      const out: BatchRestRequest = {
        id: req.id || `${batchId}_${idx}`,
        method: req.method,
        url: toRelativeUrl(req.url),
        headers: toHeaderArray(req.headers),
      };
      if (req.body !== undefined && req.body !== null) {
        const text = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        out.body = base64Encode(text);
      }
      if (req.excludeResponseHeaders !== undefined) out.exclude_response_headers = req.excludeResponseHeaders;
      return out;
    }),
  };
}

function decodeBody(body: unknown, encoding: unknown): unknown {
  if (typeof body !== 'string' || body === '') return body === '' ? null : body;
  // ServiceNow marks Base64 bodies with body_encoding: "base64". Older releases leave the field
  // out, so also try a decode when the text looks like Base64 and decodes to JSON.
  if (encoding === 'base64') return safeParseJson(base64Decode(body));
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(body) && body.length % 4 === 0) {
    try {
      const decoded = base64Decode(body);
      const parsed = JSON.parse(decoded);
      return parsed;
    } catch { /* not Base64 JSON */ }
  }
  return safeParseJson(body);
}

function headersToRecord(headers: unknown): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const h of headers) if (h && typeof h === 'object' && 'name' in h) out[String(h.name)] = String((h as BatchHeader).value);
    return out;
  }
  if (typeof headers === 'object') return headers as Record<string, string>;
  return undefined;
}

/**
 * Parse a Batch API response. Bodies are Base64-decoded and JSON-parsed, headers come back as a
 * plain object, and requests ServiceNow did not run (`unserviced_requests`) are returned as
 * items with status_code 0 so nothing is silently dropped.
 */
export function parseBatchResponse(raw: any): BatchResponseItem[] {
  if (!raw || !Array.isArray(raw.serviced_requests)) {
    throw new ServiceNowError('Invalid batch response: missing serviced_requests', 'API_ERROR');
  }

  const items: BatchResponseItem[] = raw.serviced_requests.map((item: any) => {
    const body = withoutSecrets(decodeBody(item.body, item.body_encoding), '/table/sys_properties');
    return {
      id: item.id,
      status_code: Number(item.status_code),
      status_text: item.status_text,
      headers: headersToRecord(item.headers),
      body,
      error: Number(item.status_code) >= 400 ? (extractError(body) ?? item.status_text ?? 'Request failed') : undefined,
    };
  });

  for (const u of Array.isArray(raw.unserviced_requests) ? raw.unserviced_requests : []) {
    const id = typeof u === 'string' ? u : u?.id;
    items.push({ id, status_code: 0, body: null, error: 'Not run by ServiceNow (unserviced request)' });
  }
  return items;
}

function safeParseJson(text: unknown): unknown {
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractError(body: unknown): string | undefined {
  if (!body) return undefined;
  const obj = typeof body === 'string' ? safeParseJson(body) : body;
  if (typeof obj === 'object' && obj !== null && 'error' in obj) {
    const err = (obj as { error: { message?: string; detail?: string } }).error;
    return err?.message || err?.detail || 'Unknown error';
  }
  return undefined;
}
