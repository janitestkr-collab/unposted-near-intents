import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CANONICAL_DECIMALS,
  centUnit,
  formatDiffDisplay,
  maxTargetAtomic,
  parseDecimalToAtomic,
  parseTargetUsdc,
  pow10,
} from '../../src/domain/amount.ts';
import {
  computeInitialSuggestedTarget,
  evaluateCover,
} from '../../src/domain/cover.ts';
import { buildLocalLimitOrderPreview } from '../../src/domain/order-preview.ts';
import { NetworkPolicy } from '../../src/net/policy.ts';
import {
  CANONICAL_BSC_ASSETS,
  validatePrivateBalances,
  validateTokensCatalog,
} from '../../src/net/validate.ts';

const USDC_ID = CANONICAL_BSC_ASSETS.USDC.assetId;
const BNB_ID = CANONICAL_BSC_ASSETS.BNB.assetId;
const USDT_ID = CANONICAL_BSC_ASSETS.USDT.assetId;

test('T01: 0.1 BNB x 18 decimals equals 100000000000000000n', () => {
  const atomic = parseDecimalToAtomic('0.1', 18);
  assert.equal(atomic, 100_000_000_000_000_000n);
  assert.equal(atomic?.toString(), '100000000000000000');
});

test('T02: USDC 43.45 expands cleanly to 43450000000000000000n', () => {
  const res = parseTargetUsdc('43.45', 18);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.atomic, 43_450_000_000_000_000_000n);
    assert.equal(res.atomic.toString(), '43450000000000000000');
  }
});

test('T03: 0, negative, and empty target halt verdict', () => {
  for (const raw of ['0', '0.00', '-1', '-43.45', '']) {
    const parsed = parseTargetUsdc(raw, 18);
    assert.equal(parsed.ok, false, `expected reject for "${raw}"`);
  }
  const decision = evaluateCover({
    privateBalanceAtomic: 0n,
    quoteMinOutAtomic: 43_455_000_000_000_000_000n,
    targetAtomic: null,
  });
  assert.equal(decision.status, 'invalid_target');
});

test('T04: 1e2, 1,000, whitespace, signs, and currency symbols do not implicitly convert', () => {
  for (const raw of ['1e2', '1E2', '1,000', ' 43.45', '43.45 ', '+43.45', '$43.45', '43.45 USDC']) {
    const parsed = parseTargetUsdc(raw, 18);
    assert.equal(parsed.ok, false, `expected reject for "${raw}"`);
    if (!parsed.ok) assert.equal(parsed.code, 'invalid_format');
  }
});

test('T05: 0.001 (>2 decimals) and 13-digit integer return range errors', () => {
  const dec = parseTargetUsdc('0.001', 18);
  assert.equal(dec.ok, false);
  if (!dec.ok) assert.equal(dec.code, 'too_many_decimals');

  const big = parseTargetUsdc('1000000000000', 18);
  assert.equal(big.ok, false);
  if (!big.ok) assert.equal(big.code, 'integer_too_long');
});

test('T06: max input and atomic values > 2^53 preserve exact bigint precision', () => {
  const maxStr = '999999999999.99';
  const parsed = parseTargetUsdc(maxStr, 18);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.atomic, 999_999_999_999_990_000_000_000_000_000n);
    assert.ok(parsed.atomic > BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(parsed.atomic, maxTargetAtomic(18));
    // Verify 1 wei difference is never lost
    assert.notEqual(parsed.atomic, parsed.atomic - 1n);
  }
});

test('T07: P=0, Q=43.455, T=43.46 is short by 0.005 (<0.01 USDC)', () => {
  const Q = parseDecimalToAtomic('43.455', 18)!;
  const T = parseDecimalToAtomic('43.46', 18)!;
  const d = evaluateCover({
    privateBalanceAtomic: 0n,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'shortfall');
  assert.equal(d.deltaAtomic, -parseDecimalToAtomic('0.005', 18)!);
  assert.equal(d.diffDisplay?.display, '<0.01 USDC');
  assert.equal(d.diffDisplay?.exact, '0.005 USDC');
  assert.equal(d.zeroPrivateBalance, true);
});

test('T08: stepping down one cent from T07 flips to 0.005 spare with 0 fetches', () => {
  let fetches = 0;
  const policy = new NetworkPolicy(async () => {
    fetches += 1;
    throw new Error('Must not fetch');
  });
  policy.markSnapshotRequestBaseline();

  const Q = parseDecimalToAtomic('43.455', 18)!;
  const T = parseDecimalToAtomic('43.46', 18)! - centUnit(18);
  assert.equal(T, parseDecimalToAtomic('43.45', 18));

  const d = evaluateCover({
    privateBalanceAtomic: 0n,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'lot_covers_target');
  assert.equal(d.deltaAtomic, parseDecimalToAtomic('0.005', 18));
  assert.equal(d.diffDisplay?.display, '<0.01 USDC');
  assert.equal(d.diffDisplay?.exact, '0.005 USDC');
  assert.equal(fetches, 0);
  assert.equal(policy.getRequestsSinceSnapshot(), 0);
});

test('T09: P+Q == T is covered with zero difference', () => {
  const P = parseDecimalToAtomic('10', 18)!;
  const Q = parseDecimalToAtomic('35', 18)!;
  const T = parseDecimalToAtomic('45', 18)!;
  const d = evaluateCover({
    privateBalanceAtomic: P,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'lot_covers_target');
  assert.equal(d.deltaAtomic, 0n);
  assert.equal(d.diffDisplay?.display, '0 USDC');
});

test('T10: P == T returns Already covered and no limit order draft', () => {
  const P = parseDecimalToAtomic('45', 18)!;
  const Q = parseDecimalToAtomic('43.455', 18)!;
  const T = parseDecimalToAtomic('45', 18)!;
  const d = evaluateCover({
    privateBalanceAtomic: P,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'already_covered');
  assert.equal(d.requiredFromLotAtomic, 0n);
  assert.equal(d.hasLimitOrderDraft, false);
  const draft = buildLocalLimitOrderPreview({
    requiredUsdcAtomic: d.requiredFromLotAtomic ?? 0n,
    baseAssetId: BNB_ID,
    quoteAssetId: USDC_ID,
  });
  assert.equal(draft, null);
});

test('T11: P > T yields R=0 and never produces a negative limit price', () => {
  const P = parseDecimalToAtomic('60', 18)!;
  const Q = parseDecimalToAtomic('43.455', 18)!;
  const T = parseDecimalToAtomic('45', 18)!;
  const d = evaluateCover({
    privateBalanceAtomic: P,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'already_covered');
  assert.equal(d.requiredFromLotAtomic, 0n);
  assert.equal(
    buildLocalLimitOrderPreview({
      requiredUsdcAtomic: d.requiredFromLotAtomic ?? 0n,
      baseAssetId: BNB_ID,
      quoteAssetId: USDC_ID,
    }),
    null,
  );
});

test('T12: P=2, Q=43.455, T=45 flips verdict only when private balance is counted', () => {
  const P = parseDecimalToAtomic('2', 18)!;
  const Q = parseDecimalToAtomic('43.455', 18)!;
  const T = parseDecimalToAtomic('45', 18)!;
  const d = evaluateCover({
    privateBalanceAtomic: P,
    quoteMinOutAtomic: Q,
    targetAtomic: T,
  });
  assert.equal(d.status, 'lot_covers_target');
  assert.equal(d.privateBalanceChangesResult, true);
  assert.equal(d.publicOnlyShortfallAtomic, parseDecimalToAtomic('1.545', 18));
  assert.equal(d.deltaAtomic, parseDecimalToAtomic('0.455', 18));
  assert.equal(d.subline, 'Private balance changes the result.');
});

test('T13: valid balances payload without target tokenId yields P=0', () => {
  const res = validatePrivateBalances(
    {
      balances: [
        { tokenId: USDT_ID, available: '5000000000000000000', source: 'private' },
      ],
    },
    USDC_ID,
  );
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.availableAtomic, 0n);

  const empty = validatePrivateBalances({ balances: [] }, USDC_ID);
  assert.equal(empty.ok, true);
  if (empty.ok) assert.equal(empty.availableAtomic, 0n);
});

test('T14: missing or null balances array yields Unknown', () => {
  assert.equal(validatePrivateBalances({}, USDC_ID).ok, false);
  assert.equal(validatePrivateBalances({ balances: null }, USDC_ID).ok, false);
  assert.equal(validatePrivateBalances(null, USDC_ID).ok, false);

  const d = evaluateCover({
    privateBalanceAtomic: null,
    quoteMinOutAtomic: parseDecimalToAtomic('43.455', 18)!,
    targetAtomic: parseDecimalToAtomic('43.46', 18)!,
  });
  assert.equal(d.status, 'unknown_balance');
  assert.equal(d.headline, 'Unknown');
});

test('T15: duplicate tokenId or non-private source is rejected', () => {
  const dup = validatePrivateBalances(
    {
      balances: [
        { tokenId: USDC_ID, available: '100', source: 'private' },
        { tokenId: USDC_ID, available: '200', source: 'private' },
      ],
    },
    USDC_ID,
  );
  assert.equal(dup.ok, false);

  const wrongSrc = validatePrivateBalances(
    {
      balances: [{ tokenId: USDC_ID, available: '100', source: 'public' }],
    },
    USDC_ID,
  );
  assert.equal(wrongSrc.ok, false);
});

test('T16: negative, exponential, or numeric available balance is rejected', () => {
  for (const bad of ['-1', '1e18', '1.5', 100, null]) {
    const res = validatePrivateBalances(
      { balances: [{ tokenId: USDC_ID, available: bad, source: 'private' }] },
      USDC_ID,
    );
    assert.equal(res.ok, false, `expected reject for available=${String(bad)}`);
  }
});

test('T17: same symbol on other chains and deprecated tokens are ignored; canonical BSC adopted', () => {
  const catalog = validateTokensCatalog([
    { blockchain: 'eth', symbol: 'USDC', assetId: 'nep141:eth-usdc.omdep.near', decimals: 6 },
    { blockchain: 'bsc', symbol: 'USDC_DEPRECATED', assetId: 'nep141:old-usdc.omdep.near', decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDC', assetId: 'nep141:old-flag.omdep.near', decimals: 18, deprecated: true },
    { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDC', assetId: USDC_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDT', assetId: USDT_ID, decimals: 18 },
  ]);
  assert.equal(catalog.ok, true);
  if (catalog.ok) {
    assert.equal(catalog.catalog.bnb.assetId, BNB_ID);
    assert.equal(catalog.catalog.usdc.assetId, USDC_ID);
    assert.equal(catalog.catalog.usdt.assetId, USDT_ID);
  }
});

test('T18: duplicate canonical ID or altered decimals halts validation', () => {
  const dup = validateTokensCatalog([
    { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDC', assetId: USDC_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDT', assetId: USDT_ID, decimals: 18 },
  ]);
  assert.equal(dup.ok, false);

  const wrongDec = validateTokensCatalog([
    { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
    { blockchain: 'bsc', symbol: 'USDC', assetId: USDC_ID, decimals: 6 },
    { blockchain: 'bsc', symbol: 'USDT', assetId: USDT_ID, decimals: 18 },
  ]);
  assert.equal(wrongDec.ok, false);
});

test('T19: K=0 or K+u beyond max target disables automatic target suggestion', () => {
  // Below 0.01 USDC -> K = 0
  assert.equal(computeInitialSuggestedTarget(centUnit(18) - 1n, 18), null);
  assert.equal(computeInitialSuggestedTarget(0n, 18), null);
  // At max target -> K+u exceeds limit
  assert.equal(computeInitialSuggestedTarget(maxTargetAtomic(18), 18), null);
  // Valid case -> K+u
  const q = parseDecimalToAtomic('43.455', CANONICAL_DECIMALS)!;
  assert.equal(computeInitialSuggestedTarget(q, 18), parseDecimalToAtomic('43.46', 18));
});

test('T20: 1 wei shortfall never rounds down to 0', () => {
  const diff = formatDiffDisplay(1n, 18, 'shortfall');
  assert.equal(diff.display, '<0.01 USDC');
  assert.equal(diff.isSubCent, true);
  assert.notEqual(diff.display, '0 USDC');
  assert.notEqual(diff.display, '0.00 USDC');
  assert.ok(pow10(18) > 1n);
});
