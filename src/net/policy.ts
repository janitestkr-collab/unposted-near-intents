export const ONE_CLICK_ORIGIN = 'https://1click.chaindefuser.com';
export const FASTNEAR_RPC_ORIGIN = 'https://free.rpc.fastnear.com';

export const REQUEST_TIMEOUT_MS = 8_000;
export const TOTAL_FLOW_TIMEOUT_MS = 20_000;
export const MAX_TOKENS_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_STANDARD_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_RETRY_AFTER_SEC = 60;

export type HttpMethod = 'GET' | 'POST';

export type NetworkErrorKind =
  | 'blocked_endpoint'
  | 'blocked_non_dry'
  | 'unauthorized_401'
  | 'forbidden_403'
  | 'rate_limited_429'
  | 'bad_request_400'
  | 'server_error_5xx'
  | 'http_error'
  | 'network_or_cors'
  | 'timeout'
  | 'aborted'
  | 'redirect_blocked'
  | 'response_too_large'
  | 'unexpected_html'
  | 'invalid_json';

export class PolicyError extends Error {
  readonly kind: NetworkErrorKind;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    kind: NetworkErrorKind,
    message: string,
    options?: { httpStatus?: number | null; retryAfterSeconds?: number | null },
  ) {
    super(message);
    this.name = 'PolicyError';
    this.kind = kind;
    this.httpStatus = options?.httpStatus ?? null;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
  }
}

interface AllowedRoute {
  readonly method: HttpMethod;
  readonly origin: string;
  readonly path: string;
  readonly maxBytes: number;
  readonly requireDryTrue?: boolean;
}

const ALLOWED_ROUTES: readonly AllowedRoute[] = [
  {
    method: 'GET',
    origin: ONE_CLICK_ORIGIN,
    path: '/v0/tokens',
    maxBytes: MAX_TOKENS_BYTES,
  },
  {
    method: 'POST',
    origin: ONE_CLICK_ORIGIN,
    path: '/v0/auth/authenticate',
    maxBytes: MAX_STANDARD_BYTES,
  },
  {
    method: 'POST',
    origin: ONE_CLICK_ORIGIN,
    path: '/v0/auth/refresh',
    maxBytes: MAX_STANDARD_BYTES,
  },
  {
    method: 'GET',
    origin: ONE_CLICK_ORIGIN,
    path: '/v0/account/balances',
    maxBytes: MAX_STANDARD_BYTES,
  },
  {
    method: 'POST',
    origin: ONE_CLICK_ORIGIN,
    path: '/v0/quote',
    maxBytes: MAX_STANDARD_BYTES,
    requireDryTrue: true,
  },
  {
    method: 'POST',
    origin: FASTNEAR_RPC_ORIGIN,
    path: '/',
    maxBytes: MAX_STANDARD_BYTES,
  },
] as const;

export function parseRetryAfterSeconds(headerValue: string | null, nowMs: number = Date.now()): number {
  if (!headerValue) return DEFAULT_RETRY_AFTER_SEC;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs > 0 ? secs : DEFAULT_RETRY_AFTER_SEC;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - nowMs) / 1000);
    return diffSec > 0 ? diffSec : DEFAULT_RETRY_AFTER_SEC;
  }
  return DEFAULT_RETRY_AFTER_SEC;
}

export function classifyHttpStatus(
  status: number,
  retryAfterHeader: string | null = null,
  nowMs: number = Date.now(),
): PolicyError {
  if (status === 401) {
    return new PolicyError('unauthorized_401', 'HTTP 401 · Partner or session authorization required.', {
      httpStatus: 401,
    });
  }
  if (status === 403) {
    return new PolicyError('forbidden_403', 'HTTP 403 · Access denied by provider.', {
      httpStatus: 403,
    });
  }
  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader, nowMs);
    return new PolicyError(
      'rate_limited_429',
      `HTTP 429 · Rate limited. Wait ${retryAfterSeconds}s before retrying.`,
      { httpStatus: 429, retryAfterSeconds },
    );
  }
  if (status === 400 || status === 422) {
    return new PolicyError('bad_request_400', `HTTP ${status} · Provider rejected the request.`, {
      httpStatus: status,
    });
  }
  if (status >= 500 && status <= 599) {
    return new PolicyError('server_error_5xx', `HTTP ${status} · Provider temporarily unavailable.`, {
      httpStatus: status,
    });
  }
  return new PolicyError('http_error', `HTTP ${status} · Unexpected response status.`, {
    httpStatus: status,
  });
}

function matchAllowedRoute(method: HttpMethod, urlStr: string): AllowedRoute {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new PolicyError('blocked_endpoint', 'Blocked invalid URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.search !== '' || parsed.hash !== '') {
    throw new PolicyError('blocked_endpoint', 'Blocked URL with non-HTTPS protocol or query parameters.');
  }
  const route = ALLOWED_ROUTES.find(
    (r) => r.method === method && r.origin === parsed.origin && r.path === parsed.pathname,
  );
  if (!route) {
    throw new PolicyError('blocked_endpoint', 'Endpoint is outside the strict allowlist.');
  }
  return route;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const clHeader = response.headers.get('content-length');
  if (clHeader && /^\d+$/.test(clHeader.trim())) {
    const declared = Number.parseInt(clHeader.trim(), 10);
    if (declared > maxBytes) {
      throw new PolicyError('response_too_large', 'Provider response exceeded byte limit.');
    }
  }

  const makeAbortPromise = (): { promise: Promise<never>; cleanup: () => void } => {
    let onAbort: (() => void) | null = null;
    const promise = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      onAbort = () => {
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return {
      promise,
      cleanup: () => {
        if (onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      },
    };
  };

  if (!response.body) {
    const abortRace = makeAbortPromise();
    try {
      const text = await Promise.race([response.text(), abortRace.promise]);
      const byteLen = new TextEncoder().encode(text).byteLength;
      if (byteLen > maxBytes) {
        throw new PolicyError('response_too_large', 'Provider response exceeded byte limit.');
      }
      return text;
    } finally {
      abortRace.cleanup();
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  let onCancelAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const triggerAbort = (): void => {
      void reader.cancel().catch(() => {
        // ignore cancel errors on already-closed streams
      });
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      triggerAbort();
      return;
    }
    onCancelAbort = triggerAbort;
    signal.addEventListener('abort', triggerAbort, { once: true });
  });
  // Prevent unhandled rejection if abort fires synchronously with normal exit
  abortPromise.catch(() => {});

  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PolicyError('response_too_large', 'Provider response exceeded byte limit.');
        }
        chunks.push(value);
      }
    }
  } finally {
    if (onCancelAbort) {
      signal.removeEventListener('abort', onCancelAbort);
    }
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

export interface PolicyRequestOptions {
  readonly method: HttpMethod;
  readonly url: string;
  readonly body?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly allowErrorStatus?: readonly number[];
}

export interface PolicyJsonResponse {
  readonly status: number;
  readonly json: unknown;
  readonly receivedAtMs: number;
  readonly retryAfterSeconds: number | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class NetworkPolicy {
  private readonly fetchImpl: FetchLike;
  private totalRequests = 0;
  private snapshotBaseCount = 0;
  private generation = 0;

  constructor(fetchImpl?: FetchLike) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getTotalRequestCount(): number {
    return this.totalRequests;
  }

  markSnapshotRequestBaseline(): void {
    this.snapshotBaseCount = this.totalRequests;
  }

  getRequestsSinceSnapshot(): number {
    return Math.max(0, this.totalRequests - this.snapshotBaseCount);
  }

  getGeneration(): number {
    return this.generation;
  }

  bumpGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  async requestJson(options: PolicyRequestOptions): Promise<PolicyJsonResponse> {
    const route = matchAllowedRoute(options.method, options.url);

    let serializedBody: string | undefined;
    if (options.method === 'POST') {
      if (!options.body || typeof options.body !== 'object') {
        throw new PolicyError('bad_request_400', 'POST request requires a JSON body.');
      }
      if (route.requireDryTrue && options.body['dry'] !== true) {
        throw new PolicyError('blocked_non_dry', 'Quote requests must enforce dry === true.');
      }
      serializedBody = JSON.stringify(options.body);
    }

    const headers: Record<string, string> = {};
    if (options.method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        const lower = k.toLowerCase();
        // Restrict outbound headers to explicitly permitted auth/key headers only
        if (lower === 'authorization' || lower === 'x-api-key') {
          headers[k] = v;
        }
      }
    }

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new PolicyError('aborted', 'Request cancelled.');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    this.totalRequests += 1;

    let response: Response;
    let rawText: string;
    let receivedAtMs: number;
    let retryAfterSeconds: number | null;
    let isAllowedError: boolean;
    let contentType: string;

    try {
      response = await this.fetchImpl(options.url, {
        method: options.method,
        headers,
        body: serializedBody,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });

      receivedAtMs = Date.now();

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        throw new PolicyError('redirect_blocked', 'Redirects are blocked for provider calls.', {
          httpStatus: response.status,
        });
      }

      const retryAfterHeader = response.headers.get('retry-after');
      retryAfterSeconds =
        response.status === 429
          ? parseRetryAfterSeconds(retryAfterHeader, receivedAtMs)
          : null;

      isAllowedError = options.allowErrorStatus?.includes(response.status) ?? false;
      if (!response.ok && !isAllowedError) {
        throw classifyHttpStatus(response.status, retryAfterHeader, receivedAtMs);
      }

      contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      rawText = await readBoundedText(response, route.maxBytes, controller.signal);
    } catch (err) {
      if (err instanceof PolicyError) {
        throw err;
      }
      if (timedOut) {
        throw new PolicyError('timeout', 'Request timed out after 8 seconds.');
      }
      if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw new PolicyError('aborted', 'Request cancelled.');
      }
      const msg = err instanceof Error ? err.message : '';
      if (/redirect/i.test(msg)) {
        throw new PolicyError('redirect_blocked', 'Redirects are blocked for provider calls.');
      }
      throw new PolicyError(
        'network_or_cors',
        'Network or CORS error contacting provider. Check connectivity and retry.',
      );
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    const trimmed = rawText.trimStart();

    if (contentType.includes('text/html') || trimmed.startsWith('<')) {
      if (isAllowedError) {
        return { status: response.status, json: null, receivedAtMs, retryAfterSeconds };
      }
      throw new PolicyError('unexpected_html', 'Provider returned HTML instead of JSON.', {
        httpStatus: response.status,
      });
    }

    let parsed: unknown = null;
    if (trimmed.length > 0) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        if (isAllowedError) {
          return { status: response.status, json: null, receivedAtMs, retryAfterSeconds };
        }
        throw new PolicyError('invalid_json', 'Provider returned malformed JSON.', {
          httpStatus: response.status,
        });
      }
    }

    return {
      status: response.status,
      json: parsed,
      receivedAtMs,
      retryAfterSeconds,
    };
  }
}
