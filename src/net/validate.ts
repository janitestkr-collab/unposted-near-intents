import {
  quoteHash,
  verifyQuoteSignature,
  type OneClickQuoteResponse,
} from '@defuse-protocol/one-click-sdk-typescript';
import { CANONICAL_DECIMALS, parseAtomicUint } from '../domain/amount.ts';
import { FRESHNESS_WINDOW_MS, MAX_FUTURE_SKEW_MS } from '../domain/cover.ts';

export const CANONICAL_BSC_ASSETS = {
  BNB: {
    blockchain: 'bsc',
    symbol: 'BNB',
    assetId: 'nep141:bnb.omdep.near',
    decimals: CANONICAL_DECIMALS,
  },
  USDC: {
    blockchain: 'bsc',
    symbol: 'USDC',
    assetId: 'nep141:bnb-0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d.omdep.near',
    decimals: CANONICAL_DECIMALS,
  },
  USDT: {
    blockchain: 'bsc',
    symbol: 'USDT',
    assetId: 'nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near',
    decimals: CANONICAL_DECIMALS,
  },
} as const;

export interface VerifiedTokenAsset {
  readonly blockchain: 'bsc';
  readonly symbol: 'BNB' | 'USDC' | 'USDT';
  readonly assetId: string;
  readonly decimals: number;
}

export interface VerifiedTokenCatalog {
  readonly bnb: VerifiedTokenAsset;
  readonly usdc: VerifiedTokenAsset;
  readonly usdt: VerifiedTokenAsset;
}

export type TokenCatalogResult =
  | { readonly ok: true; readonly catalog: VerifiedTokenCatalog }
  | { readonly ok: false; readonly reason: string };

export function validateTokensCatalog(raw: unknown): TokenCatalogResult {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'Token catalog is empty or malformed.' };
  }

  const canonicalMatches: Record<'BNB' | 'USDC' | 'USDT', VerifiedTokenAsset[]> = {
    BNB: [],
    USDC: [],
    USDT: [],
  };
  const bscActiveSymbolCounts: Record<'BNB' | 'USDC' | 'USDT', number> = {
    BNB: 0,
    USDC: 0,
    USDT: 0,
  };

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const blockchain = rec['blockchain'];
    const symbol = rec['symbol'];
    const assetId = rec['assetId'];
    const decimals = rec['decimals'];
    const deprecatedFlag = rec['deprecated'] === true;

    if (typeof blockchain !== 'string' || typeof symbol !== 'string' || typeof assetId !== 'string') {
      continue;
    }
    if (deprecatedFlag || symbol.toUpperCase().includes('DEPRECATED') || assetId.toUpperCase().includes('DEPRECATED')) {
      continue;
    }
    if (blockchain !== 'bsc') {
      continue;
    }

    if (symbol === 'BNB' || symbol === 'USDC' || symbol === 'USDT') {
      bscActiveSymbolCounts[symbol] += 1;
      const expected = CANONICAL_BSC_ASSETS[symbol];
      if (assetId === expected.assetId) {
        if (decimals !== expected.decimals) {
          return {
            ok: false,
            reason: `Canonical ${symbol} decimals mismatch (expected ${expected.decimals}).`,
          };
        }
        canonicalMatches[symbol].push({
          blockchain: 'bsc',
          symbol,
          assetId,
          decimals,
        });
      }
    }
  }

  for (const sym of ['BNB', 'USDC', 'USDT'] as const) {
    if (canonicalMatches[sym].length === 0) {
      return { ok: false, reason: `Canonical BSC ${sym} token not found.` };
    }
    if (canonicalMatches[sym].length > 1) {
      return { ok: false, reason: `Duplicate canonical BSC ${sym} assetId.` };
    }
    if (bscActiveSymbolCounts[sym] > 1) {
      return { ok: false, reason: `Ambiguous BSC ${sym} entries in token catalog.` };
    }
  }

  return {
    ok: true,
    catalog: {
      bnb: canonicalMatches.BNB[0]!,
      usdc: canonicalMatches.USDC[0]!,
      usdt: canonicalMatches.USDT[0]!,
    },
  };
}

export type BalanceValidationResult =
  | { readonly ok: true; readonly availableAtomic: bigint; readonly entryCount: number }
  | { readonly ok: false; readonly reason: string };

export function validatePrivateBalances(
  raw: unknown,
  targetTokenId: string,
): BalanceValidationResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'Balances payload is missing or not an object.' };
  }
  const obj = raw as Record<string, unknown>;
  const list = obj['balances'];
  if (!Array.isArray(list)) {
    return { ok: false, reason: 'Balances array is missing or null.' };
  }

  const seenTokenIds = new Set<string>();
  let matchedAtomic: bigint | null = null;

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') {
      return { ok: false, reason: `Balance entry at index ${i} is malformed.` };
    }
    const rec = entry as Record<string, unknown>;
    const tokenId = rec['tokenId'];
    const source = rec['source'];
    const available = rec['available'];

    if (typeof tokenId !== 'string' || tokenId.trim().length === 0) {
      return { ok: false, reason: 'Balance entry missing tokenId.' };
    }
    if (source !== 'private') {
      return { ok: false, reason: `Unexpected balance source: ${String(source)}.` };
    }
    if (seenTokenIds.has(tokenId)) {
      return { ok: false, reason: 'Duplicate tokenId in balances response.' };
    }
    seenTokenIds.add(tokenId);

    const parsedAvailable = parseAtomicUint(available);
    if (parsedAvailable === null) {
      return { ok: false, reason: 'Invalid non-integer or numeric available balance.' };
    }

    if (tokenId === targetTokenId) {
      matchedAtomic = parsedAvailable;
    }
  }

  return {
    ok: true,
    availableAtomic: matchedAtomic ?? 0n,
    entryCount: list.length,
  };
}

export type ConfidentialityMode = 'public' | 'basic' | 'advanced';

export interface FixedQuoteRequestBody {
  readonly dry: true;
  readonly swapType: 'EXACT_INPUT';
  readonly slippageTolerance: number;
  readonly originAsset: string;
  readonly depositType: 'ORIGIN_CHAIN';
  readonly destinationAsset: string;
  readonly amount: string;
  readonly refundTo: string;
  readonly refundType: 'ORIGIN_CHAIN';
  readonly recipient: string;
  readonly recipientType: 'DESTINATION_CHAIN';
  readonly deadline: string;
  readonly confidentiality: ConfidentialityMode;
}

export interface VerifiedQuote {
  readonly confidentiality: ConfidentialityMode;
  readonly modeSource: 'Requested via HTTPS';
  readonly quoteHash: string;
  readonly timestampIso: string;
  readonly timestampMs: number;
  readonly observedAtMs: number;
  readonly requestDeadlineMs: number;
  readonly amountInAtomic: bigint;
  readonly amountOutAtomic: bigint;
  readonly minAmountOutAtomic: bigint;
  readonly signatureVerified: true;
}

export type QuoteValidationResult =
  | { readonly ok: true; readonly quote: VerifiedQuote }
  | { readonly ok: false; readonly reason: string };

const ALLOWED_ECHO_KEYS = new Set([
  'dry',
  'swapType',
  'slippageTolerance',
  'originAsset',
  'depositType',
  'destinationAsset',
  'amount',
  'refundTo',
  'refundType',
  'recipient',
  'recipientType',
  'deadline',
  'confidentiality',
  // Known optional defaults echoed by 1Click
  'depositMode',
  'quoteWaitingTimeMs',
  'insured',
  'appFees',
  'connectedWallets',
]);

export interface QuoteEchoInvariantsResult {
  readonly ok: true;
  readonly timestampIso: string;
  readonly timestampMs: number;
  readonly requestDeadlineMs: number;
  readonly amountInAtomic: bigint;
  readonly amountOutAtomic: bigint;
  readonly minAmountOutAtomic: bigint;
}

export function validateQuoteEchoAndInvariants(
  sentRequest: FixedQuoteRequestBody,
  rawResponse: unknown,
  observedAtMs: number,
  nowMs: number = observedAtMs,
): QuoteEchoInvariantsResult | { readonly ok: false; readonly reason: string } {
  if (!rawResponse || typeof rawResponse !== 'object') {
    return { ok: false, reason: 'Quote response is not an object.' };
  }
  const resp = rawResponse as Record<string, unknown>;
  const timestamp = resp['timestamp'];
  const echoedReq = resp['quoteRequest'];
  const quoteObj = resp['quote'];

  if (typeof timestamp !== 'string' || timestamp.length === 0) {
    return { ok: false, reason: 'Quote response missing timestamp.' };
  }
  if (!echoedReq || typeof echoedReq !== 'object') {
    return { ok: false, reason: 'Quote response missing quoteRequest.' };
  }
  if (!quoteObj || typeof quoteObj !== 'object') {
    return { ok: false, reason: 'Quote response missing quote.' };
  }

  // Strict request/echo parity (catches confidentiality & parameter tampering even when signature passes — T41, T43, T44)
  const qr = echoedReq as Record<string, unknown>;
  if (qr['dry'] !== true) {
    return { ok: false, reason: 'Echoed quoteRequest.dry is not true.' };
  }

  const requiredMatches: Array<[keyof FixedQuoteRequestBody, unknown]> = [
    ['dry', sentRequest.dry],
    ['swapType', sentRequest.swapType],
    ['slippageTolerance', sentRequest.slippageTolerance],
    ['originAsset', sentRequest.originAsset],
    ['depositType', sentRequest.depositType],
    ['destinationAsset', sentRequest.destinationAsset],
    ['amount', sentRequest.amount],
    ['refundTo', sentRequest.refundTo],
    ['refundType', sentRequest.refundType],
    ['recipient', sentRequest.recipient],
    ['recipientType', sentRequest.recipientType],
    ['deadline', sentRequest.deadline],
    ['confidentiality', sentRequest.confidentiality],
  ];

  for (const [key, expectedValue] of requiredMatches) {
    if (qr[key] !== expectedValue) {
      return {
        ok: false,
        reason: `Quote request echo mismatch on field ${key}.`,
      };
    }
  }

  for (const [k, v] of Object.entries(qr)) {
    if (v === undefined) continue;
    if (!ALLOWED_ECHO_KEYS.has(k)) {
      return { ok: false, reason: `Unexpected field in quoteRequest echo: ${k}.` };
    }
  }

  if (qr['depositMode'] !== undefined && qr['depositMode'] !== 'SIMPLE') {
    return { ok: false, reason: 'Unexpected depositMode in quoteRequest echo.' };
  }
  if (qr['quoteWaitingTimeMs'] !== undefined && qr['quoteWaitingTimeMs'] !== 0) {
    return { ok: false, reason: 'Unexpected quoteWaitingTimeMs in quoteRequest echo.' };
  }
  if (qr['insured'] !== undefined && qr['insured'] !== false) {
    return { ok: false, reason: 'Unexpected insured flag in quoteRequest echo.' };
  }
  if (qr['appFees'] !== undefined) {
    if (!Array.isArray(qr['appFees']) || qr['appFees'].length !== 0) {
      return { ok: false, reason: 'Unexpected non-empty appFees in quoteRequest echo.' };
    }
  }
  if (qr['connectedWallets'] !== undefined) {
    if (!Array.isArray(qr['connectedWallets']) || qr['connectedWallets'].length !== 0) {
      return { ok: false, reason: 'Unexpected connectedWallets in quoteRequest echo.' };
    }
  }

  // Dry quote invariants (T44, T45)
  const q = quoteObj as Record<string, unknown>;
  if (typeof q['depositAddress'] === 'string' && q['depositAddress'].trim().length > 0) {
    return { ok: false, reason: 'Dry quote unexpectedly returned a depositAddress.' };
  }
  if (q['depositAddress'] != null && q['depositAddress'] !== '') {
    return { ok: false, reason: 'Dry quote unexpectedly returned a depositAddress.' };
  }
  if (typeof q['depositMemo'] === 'string' && q['depositMemo'].trim().length > 0) {
    return { ok: false, reason: 'Dry quote unexpectedly returned a depositMemo.' };
  }

  const amountInAtomic = parseAtomicUint(q['amountIn']);
  const amountOutAtomic = parseAtomicUint(q['amountOut']);
  const minAmountOutAtomic = parseAtomicUint(q['minAmountOut']);
  const expectedAmountIn = parseAtomicUint(sentRequest.amount);

  if (
    amountInAtomic === null ||
    amountOutAtomic === null ||
    minAmountOutAtomic === null ||
    expectedAmountIn === null
  ) {
    return { ok: false, reason: 'Quote contains non-integer or missing amounts.' };
  }
  if (amountInAtomic !== expectedAmountIn) {
    return { ok: false, reason: 'Quote amountIn does not match fixed lot.' };
  }
  if (amountOutAtomic <= 0n || minAmountOutAtomic <= 0n) {
    return { ok: false, reason: 'Quote amounts must be positive.' };
  }
  if (minAmountOutAtomic > amountOutAtomic) {
    return { ok: false, reason: 'Quote minAmountOut exceeds amountOut.' };
  }

  // Timestamp & freshness check (T46)
  const timestampMs = Date.parse(timestamp);
  const requestDeadlineMs = Date.parse(sentRequest.deadline);
  if (!Number.isFinite(timestampMs) || !Number.isFinite(requestDeadlineMs)) {
    return { ok: false, reason: 'Quote timestamp or deadline could not be parsed.' };
  }
  if (timestampMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return { ok: false, reason: 'Quote timestamp is more than 5 seconds in the future.' };
  }
  if (nowMs - timestampMs >= FRESHNESS_WINDOW_MS || nowMs - observedAtMs >= FRESHNESS_WINDOW_MS) {
    return { ok: false, reason: 'Quote exceeded the 90-second freshness window.' };
  }
  if (nowMs >= requestDeadlineMs) {
    return { ok: false, reason: 'Quote request deadline has already passed.' };
  }

  return {
    ok: true,
    timestampIso: timestamp,
    timestampMs,
    requestDeadlineMs,
    amountInAtomic,
    amountOutAtomic,
    minAmountOutAtomic,
  };
}

export function validateQuoteResponse(
  sentRequest: FixedQuoteRequestBody,
  rawResponse: unknown,
  observedAtMs: number,
  nowMs: number = observedAtMs,
): QuoteValidationResult {
  if (!rawResponse || typeof rawResponse !== 'object') {
    return { ok: false, reason: 'Quote response is not an object.' };
  }
  const resp = rawResponse as Record<string, unknown>;
  const signature = resp['signature'];
  if (typeof signature !== 'string' || !signature.startsWith('ed25519:')) {
    return { ok: false, reason: 'Quote response missing ed25519 signature.' };
  }

  // Step 1: Verify cryptographic signature with SDK's hardcoded manager public key ONLY (T42)
  // Never pass any response-supplied public key.
  let sigOk = false;
  let computedHash = '';
  try {
    sigOk = verifyQuoteSignature(rawResponse as OneClickQuoteResponse);
    if (sigOk) {
      computedHash = quoteHash(rawResponse as OneClickQuoteResponse);
    }
  } catch {
    sigOk = false;
  }
  if (!sigOk || !computedHash) {
    return { ok: false, reason: 'Quote signature verification failed.' };
  }

  // Step 2: Strict request/echo parity, dry invariants, and freshness
  const inv = validateQuoteEchoAndInvariants(sentRequest, rawResponse, observedAtMs, nowMs);
  if (!inv.ok) {
    return inv;
  }

  return {
    ok: true,
    quote: {
      confidentiality: sentRequest.confidentiality,
      modeSource: 'Requested via HTTPS',
      quoteHash: computedHash,
      timestampIso: inv.timestampIso,
      timestampMs: inv.timestampMs,
      observedAtMs,
      requestDeadlineMs: inv.requestDeadlineMs,
      amountInAtomic: inv.amountInAtomic,
      amountOutAtomic: inv.amountOutAtomic,
      minAmountOutAtomic: inv.minAmountOutAtomic,
      signatureVerified: true,
    },
  };
}
