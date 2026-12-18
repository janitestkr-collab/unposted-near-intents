import {
  EIP55_TEST_VECTOR,
  FIXED_LOT_BNB_ATOMIC,
  SLIPPAGE_TOLERANCE_BPS,
} from '../domain/amount.ts';
import { NetworkPolicy, ONE_CLICK_ORIGIN, PolicyError } from './policy.ts';
import {
  validateQuoteResponse,
  validateTokensCatalog,
  type ConfidentialityMode,
  type FixedQuoteRequestBody,
  type VerifiedQuote,
  type VerifiedTokenCatalog,
} from './validate.ts';

const REQUEST_DEADLINE_MS = 600_000; // 10 minutes
const PARTNER_JWT_HEADER_RE = /^[\x21-\x7E]{10,4096}$/;

export function buildFixedQuoteRequest(params: {
  originAsset: string;
  destinationAsset: string;
  confidentiality: ConfidentialityMode;
  nowMs?: number;
}): FixedQuoteRequestBody {
  const nowMs = params.nowMs ?? Date.now();
  return {
    dry: true,
    swapType: 'EXACT_INPUT',
    slippageTolerance: SLIPPAGE_TOLERANCE_BPS,
    originAsset: params.originAsset,
    depositType: 'ORIGIN_CHAIN',
    destinationAsset: params.destinationAsset,
    amount: FIXED_LOT_BNB_ATOMIC.toString(),
    refundTo: EIP55_TEST_VECTOR,
    refundType: 'ORIGIN_CHAIN',
    recipient: EIP55_TEST_VECTOR,
    recipientType: 'DESTINATION_CHAIN',
    deadline: new Date(nowMs + REQUEST_DEADLINE_MS).toISOString(),
    confidentiality: params.confidentiality,
  };
}

export async function fetchVerifiedTokens(
  policy: NetworkPolicy,
  signal?: AbortSignal,
): Promise<VerifiedTokenCatalog> {
  const res = await policy.requestJson({
    method: 'GET',
    url: `${ONE_CLICK_ORIGIN}/v0/tokens`,
    signal,
  });
  if (res.status !== 200) {
    throw new PolicyError('http_error', `Unexpected HTTP ${res.status} from /v0/tokens.`, {
      httpStatus: res.status,
    });
  }
  const validated = validateTokensCatalog(res.json);
  if (!validated.ok) {
    throw new Error(validated.reason);
  }
  return validated.catalog;
}

export function validatePartnerApiKey(rawKey: string): string | null {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!PARTNER_JWT_HEADER_RE.test(trimmed)) return null;
  if (/^bearer\s/i.test(trimmed)) return null;
  return trimmed;
}

export async function requestVerifiedQuote(params: {
  policy: NetworkPolicy;
  originAsset: string;
  destinationAsset: string;
  confidentiality: ConfidentialityMode;
  partnerApiKey?: string;
  nowMs?: number;
  signal?: AbortSignal;
}): Promise<VerifiedQuote> {
  const nowMs = params.nowMs ?? Date.now();
  const body = buildFixedQuoteRequest({
    originAsset: params.originAsset,
    destinationAsset: params.destinationAsset,
    confidentiality: params.confidentiality,
    nowMs,
  });

  const headers: Record<string, string> = {};
  if (params.partnerApiKey !== undefined) {
    const cleanKey = validatePartnerApiKey(params.partnerApiKey);
    if (!cleanKey) {
      throw new Error('Invalid Partner JWT header format.');
    }
    headers['X-API-Key'] = cleanKey;
  }

  const res = await params.policy.requestJson({
    method: 'POST',
    url: `${ONE_CLICK_ORIGIN}/v0/quote`,
    body: body as unknown as Record<string, unknown>,
    headers,
    signal: params.signal,
  });

  if (res.status !== 200 && res.status !== 201) {
    throw new PolicyError('http_error', `Unexpected HTTP ${res.status} from /v0/quote.`, {
      httpStatus: res.status,
    });
  }

  const validated = validateQuoteResponse(body, res.json, res.receivedAtMs, Date.now());
  if (!validated.ok) {
    throw new Error(validated.reason);
  }
  return validated.quote;
}

export type AccessProbeOutcome =
  | {
      readonly level: 'basic' | 'advanced';
      readonly kind: 'partner_access_required';
      readonly httpStatus: 401;
      readonly summary: string;
    }
  | {
      readonly level: 'basic' | 'advanced';
      readonly kind: 'verified_quote';
      readonly httpStatus: number;
      readonly quote: VerifiedQuote;
      readonly summary: string;
    }
  | {
      readonly level: 'basic' | 'advanced';
      readonly kind: 'error';
      readonly errorKind: string;
      readonly httpStatus: number | null;
      readonly retryAfterSeconds: number | null;
      readonly summary: string;
    };

export async function probeConfidentialAccess(params: {
  policy: NetworkPolicy;
  originAsset: string;
  destinationAsset: string;
  level: 'basic' | 'advanced';
  partnerApiKey?: string;
  signal?: AbortSignal;
}): Promise<AccessProbeOutcome> {
  const label = params.level === 'advanced' ? 'Advanced quote' : 'Basic quote';
  const body = buildFixedQuoteRequest({
    originAsset: params.originAsset,
    destinationAsset: params.destinationAsset,
    confidentiality: params.level,
  });

  const headers: Record<string, string> = {};
  if (params.partnerApiKey !== undefined) {
    const cleanKey = validatePartnerApiKey(params.partnerApiKey);
    if (!cleanKey) {
      return {
        level: params.level,
        kind: 'error',
        errorKind: 'invalid_key',
        httpStatus: null,
        retryAfterSeconds: null,
        summary: `${label} · Invalid Partner JWT format`,
      };
    }
    headers['X-API-Key'] = cleanKey;
  }

  try {
    const res = await params.policy.requestJson({
      method: 'POST',
      url: `${ONE_CLICK_ORIGIN}/v0/quote`,
      body: body as unknown as Record<string, unknown>,
      headers,
      signal: params.signal,
      allowErrorStatus: [401],
    });

    if (res.status === 401) {
      return {
        level: params.level,
        kind: 'partner_access_required',
        httpStatus: 401,
        summary: `${label} · HTTP 401 · Partner access required`,
      };
    }

    if (res.status === 200 || res.status === 201) {
      const validated = validateQuoteResponse(body, res.json, res.receivedAtMs, Date.now());
      if (!validated.ok) {
        return {
          level: params.level,
          kind: 'error',
          errorKind: 'validation_failed',
          httpStatus: res.status,
          retryAfterSeconds: null,
          summary: `${label} · Verification failed: ${validated.reason}`,
        };
      }
      return {
        level: params.level,
        kind: 'verified_quote',
        httpStatus: res.status,
        quote: validated.quote,
        summary: `${label} · Signed · Requested via HTTPS`,
      };
    }

    return {
      level: params.level,
      kind: 'error',
      errorKind: 'http_error',
      httpStatus: res.status,
      retryAfterSeconds: res.retryAfterSeconds,
      summary: `${label} · HTTP ${res.status}`,
    };
  } catch (err) {
    if (err instanceof PolicyError) {
      return {
        level: params.level,
        kind: 'error',
        errorKind: err.kind,
        httpStatus: err.httpStatus,
        retryAfterSeconds: err.retryAfterSeconds,
        summary: `${label} · ${err.message}`,
      };
    }
    return {
      level: params.level,
      kind: 'error',
      errorKind: 'unexpected_error',
      httpStatus: null,
      retryAfterSeconds: null,
      summary: `${label} · Request failed`,
    };
  }
}
