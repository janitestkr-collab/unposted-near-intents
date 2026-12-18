import {
  CANONICAL_DECIMALS,
  centUnit,
  floorToCent,
  formatDiffDisplay,
  maxTargetAtomic,
  type DiffDisplay,
} from './amount.ts';

export const FRESHNESS_WINDOW_MS = 90_000;
export const MAX_FUTURE_SKEW_MS = 5_000;
export const MAX_OBSERVATION_GAP_MS = 30_000;

export interface ObservationTiming {
  quoteTimestampMs: number;
  quoteObservedAtMs: number;
  balanceObservedAtMs: number;
  requestDeadlineMs: number;
  sessionExpiresAtMs: number;
}

export type FreshnessFailureReason =
  | 'invalid_timestamp'
  | 'quote_timestamp_future'
  | 'observation_skew_30s'
  | 'session_expired'
  | 'deadline_passed'
  | 'expired_90s';

export interface FreshnessStatus {
  fresh: boolean;
  reason: FreshnessFailureReason | null;
  expiresAtMs: number;
  remainingMs: number;
}

export function evaluateFreshness(
  timing: ObservationTiming,
  nowMs: number,
): FreshnessStatus {
  const values = [
    nowMs,
    timing.quoteTimestampMs,
    timing.quoteObservedAtMs,
    timing.balanceObservedAtMs,
    timing.requestDeadlineMs,
    timing.sessionExpiresAtMs,
  ];
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) {
    return { fresh: false, reason: 'invalid_timestamp', expiresAtMs: 0, remainingMs: 0 };
  }

  if (timing.quoteTimestampMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return { fresh: false, reason: 'quote_timestamp_future', expiresAtMs: 0, remainingMs: 0 };
  }

  if (Math.abs(timing.balanceObservedAtMs - timing.quoteObservedAtMs) > MAX_OBSERVATION_GAP_MS) {
    return { fresh: false, reason: 'observation_skew_30s', expiresAtMs: 0, remainingMs: 0 };
  }

  const expiresBy90s = Math.min(
    timing.quoteTimestampMs + FRESHNESS_WINDOW_MS,
    timing.quoteObservedAtMs + FRESHNESS_WINDOW_MS,
    timing.balanceObservedAtMs + FRESHNESS_WINDOW_MS,
  );
  const expiresAtMs = Math.min(
    expiresBy90s,
    timing.requestDeadlineMs,
    timing.sessionExpiresAtMs,
  );
  const remainingMs = Math.max(0, expiresAtMs - nowMs);

  if (nowMs >= timing.sessionExpiresAtMs) {
    return { fresh: false, reason: 'session_expired', expiresAtMs, remainingMs: 0 };
  }
  if (nowMs >= timing.requestDeadlineMs) {
    return { fresh: false, reason: 'deadline_passed', expiresAtMs, remainingMs: 0 };
  }
  if (nowMs >= expiresBy90s) {
    return { fresh: false, reason: 'expired_90s', expiresAtMs, remainingMs: 0 };
  }

  return { fresh: true, reason: null, expiresAtMs, remainingMs };
}

export function computeInitialSuggestedTarget(
  combinedAtomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
): bigint | null {
  if (combinedAtomic <= 0n) return null;
  const u = centUnit(decimals);
  const k = floorToCent(combinedAtomic, decimals);
  if (k <= 0n) return null;
  const suggested = k + u;
  if (suggested > maxTargetAtomic(decimals)) return null;
  return suggested;
}

export type CoverStatus =
  | 'already_covered'
  | 'lot_covers_target'
  | 'shortfall'
  | 'unknown_balance'
  | 'stale'
  | 'invalid_target'
  | 'confidential_unavailable';

export interface CoverInput {
  privateBalanceAtomic: bigint | null;
  quoteMinOutAtomic: bigint | null;
  targetAtomic: bigint | null;
  decimals?: number;
  freshness?: FreshnessStatus | null;
  confidentialUnavailable?: boolean;
}

export interface CoverDecision {
  status: CoverStatus;
  headline: string;
  subline: string;
  privateBalanceAtomic: bigint | null;
  quoteMinOutAtomic: bigint | null;
  combinedAtomic: bigint | null;
  targetAtomic: bigint | null;
  requiredFromLotAtomic: bigint | null;
  deltaAtomic: bigint | null;
  diffDisplay: DiffDisplay | null;
  combinedDiffDisplay: DiffDisplay | null;
  privateSurplusAtomic: bigint | null;
  privateSurplusDisplay: DiffDisplay | null;
  privateBalanceChangesResult: boolean;
  zeroPrivateBalance: boolean;
  publicOnlyShortfallAtomic: bigint | null;
  hasLimitOrderDraft: boolean;
}

export function evaluateCover(input: CoverInput): CoverDecision {
  const decimals = input.decimals ?? CANONICAL_DECIMALS;
  const P = input.privateBalanceAtomic;
  const Q = input.quoteMinOutAtomic;
  const T = input.targetAtomic;

  if (input.confidentialUnavailable) {
    return {
      status: 'confidential_unavailable',
      headline: 'Confidential quote unavailable',
      subline: 'Explicitly switch back to public quote or retry with eligible partner access.',
      privateBalanceAtomic: P,
      quoteMinOutAtomic: null,
      combinedAtomic: null,
      targetAtomic: T,
      requiredFromLotAtomic: null,
      deltaAtomic: null,
      diffDisplay: null,
      combinedDiffDisplay: null,
      privateSurplusAtomic: null,
      privateSurplusDisplay: null,
      privateBalanceChangesResult: false,
      zeroPrivateBalance: P === 0n,
      publicOnlyShortfallAtomic: null,
      hasLimitOrderDraft: false,
    };
  }

  if (input.freshness && !input.freshness.fresh) {
    return {
      status: 'stale',
      headline: 'Quote expired',
      subline: 'Refresh quote to re-verify private balance and signed minimum.',
      privateBalanceAtomic: P,
      quoteMinOutAtomic: Q,
      combinedAtomic: P !== null && Q !== null ? P + Q : null,
      targetAtomic: T,
      requiredFromLotAtomic: null,
      deltaAtomic: null,
      diffDisplay: null,
      combinedDiffDisplay: null,
      privateSurplusAtomic: null,
      privateSurplusDisplay: null,
      privateBalanceChangesResult: false,
      zeroPrivateBalance: P === 0n,
      publicOnlyShortfallAtomic: null,
      hasLimitOrderDraft: false,
    };
  }

  if (P === null) {
    return {
      status: 'unknown_balance',
      headline: 'Unknown',
      subline: 'Balance unavailable. Reconnect to check coverage.',
      privateBalanceAtomic: null,
      quoteMinOutAtomic: Q,
      combinedAtomic: null,
      targetAtomic: T,
      requiredFromLotAtomic: null,
      deltaAtomic: null,
      diffDisplay: null,
      combinedDiffDisplay: null,
      privateSurplusAtomic: null,
      privateSurplusDisplay: null,
      privateBalanceChangesResult: false,
      zeroPrivateBalance: false,
      publicOnlyShortfallAtomic: Q !== null && T !== null && T > Q ? T - Q : null,
      hasLimitOrderDraft: false,
    };
  }

  if (T === null || T <= 0n || Q === null || Q <= 0n) {
    return {
      status: 'invalid_target',
      headline: 'Enter a valid target',
      subline: 'Adjust target in 0.01 USDC steps to check coverage.',
      privateBalanceAtomic: P,
      quoteMinOutAtomic: Q,
      combinedAtomic: Q !== null ? P + Q : null,
      targetAtomic: T,
      requiredFromLotAtomic: null,
      deltaAtomic: null,
      diffDisplay: null,
      combinedDiffDisplay: null,
      privateSurplusAtomic: null,
      privateSurplusDisplay: null,
      privateBalanceChangesResult: false,
      zeroPrivateBalance: P === 0n,
      publicOnlyShortfallAtomic: null,
      hasLimitOrderDraft: false,
    };
  }

  const C = P + Q;
  const R = T > P ? T - P : 0n;
  const D = C - T;
  const zeroPrivateBalance = P === 0n;
  const privateBalanceChangesResult = !zeroPrivateBalance && Q < T && T <= C;
  const publicOnlyShortfallAtomic = T > Q ? T - Q : null;

  if (P >= T) {
    const spareFromPrivate = P - T;
    const privateSurplusDisplay = formatDiffDisplay(spareFromPrivate, decimals, 'spare');
    const combinedDiffDisplay = formatDiffDisplay(D, decimals, 'spare');
    const baseSubline =
      spareFromPrivate === 0n
        ? 'No swap needed. Private balance matches the target.'
        : `No swap needed. ${privateSurplusDisplay.display} above target in private balance.`;
    return {
      status: 'already_covered',
      headline: 'Already covered',
      subline: privateBalanceChangesResult
        ? `${baseSubline} Private balance changes the result.`
        : baseSubline,
      privateBalanceAtomic: P,
      quoteMinOutAtomic: Q,
      combinedAtomic: C,
      targetAtomic: T,
      requiredFromLotAtomic: 0n,
      deltaAtomic: D,
      diffDisplay: combinedDiffDisplay,
      combinedDiffDisplay,
      privateSurplusAtomic: spareFromPrivate,
      privateSurplusDisplay,
      privateBalanceChangesResult,
      zeroPrivateBalance: false,
      publicOnlyShortfallAtomic,
      hasLimitOrderDraft: false,
    };
  }

  if (T <= C) {
    const diff = formatDiffDisplay(D, decimals, 'spare');
    const subline = privateBalanceChangesResult
      ? 'Private balance changes the result.'
      : zeroPrivateBalance
        ? 'No existing USDC in this session.'
        : 'Private balance plus one lot covers the target.';
    return {
      status: 'lot_covers_target',
      headline: 'Lot covers target',
      subline,
      privateBalanceAtomic: P,
      quoteMinOutAtomic: Q,
      combinedAtomic: C,
      targetAtomic: T,
      requiredFromLotAtomic: R,
      deltaAtomic: D,
      diffDisplay: diff,
      combinedDiffDisplay: diff,
      privateSurplusAtomic: null,
      privateSurplusDisplay: null,
      privateBalanceChangesResult,
      zeroPrivateBalance,
      publicOnlyShortfallAtomic,
      hasLimitOrderDraft: R > 0n,
    };
  }

  const shortfallMagnitude = T - C;
  const diff = formatDiffDisplay(shortfallMagnitude, decimals, 'shortfall');
  return {
    status: 'shortfall',
    headline: `Short by ${diff.display}`,
    subline: zeroPrivateBalance
      ? 'No existing USDC in this session.'
      : 'Private balance plus one lot stays below target.',
    privateBalanceAtomic: P,
    quoteMinOutAtomic: Q,
    combinedAtomic: C,
    targetAtomic: T,
    requiredFromLotAtomic: R,
    deltaAtomic: D,
    diffDisplay: diff,
    combinedDiffDisplay: diff,
    privateSurplusAtomic: null,
    privateSurplusDisplay: null,
    privateBalanceChangesResult: false,
    zeroPrivateBalance,
    publicOnlyShortfallAtomic,
    hasLimitOrderDraft: R > 0n,
  };
}
