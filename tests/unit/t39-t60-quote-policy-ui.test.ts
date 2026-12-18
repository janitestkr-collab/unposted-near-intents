import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  quoteHash,
  verifyQuoteSignature,
  type OneClickQuoteResponse,
} from '@defuse-protocol/one-click-sdk-typescript';
import {
  centUnit,
  parseDecimalToAtomic,
} from '../../src/domain/amount.ts';
import {
  evaluateCover,
  evaluateFreshness,
} from '../../src/domain/cover.ts';
import {
  buildLocalLimitOrderPreview,
  formatRequiredLimitPrice,
} from '../../src/domain/order-preview.ts';
import {
  DEFAULT_RETRY_AFTER_SEC,
  FASTNEAR_RPC_ORIGIN,
  NetworkPolicy,
  ONE_CLICK_ORIGIN,
  PolicyError,
  classifyHttpStatus,
} from '../../src/net/policy.ts';
import {
  buildFixedQuoteRequest,
  fetchVerifiedTokens,
  probeConfidentialAccess,
  validatePartnerApiKey,
} from '../../src/net/quote.ts';
import { base58Encode } from '../../src/net/rpc.ts';
import {
  CANONICAL_BSC_ASSETS,
  validateQuoteEchoAndInvariants,
  validateQuoteResponse,
  type FixedQuoteRequestBody,
} from '../../src/net/validate.ts';
import { FreshnessExpiryScheduler } from '../../src/partner.ts';
import {
  DiagnosticCooldownTracker,
  DiagnosticProbeTracker,
  buildAnonymousSummary,
  clearProofPanel,
  formatFreshnessText,
  updateProofDiagnosticCooldowns,
} from '../../src/ui/proof.ts';
import {
  CalibratedRulerView,
  LOUPE_TRACK_WIDTH,
  MAIN_TRACK_WIDTH,
  computeLoupeGeometry,
} from '../../src/ui/rule.ts';
import {
  applyTargetReset,
  attachResetButtonHandler,
  attachTargetInputHandlers,
  attachTargetSliderHandlers,
  computeExpandedAxisMax,
  computeSnapshotAxisMax,
  resetRangeSliderElement,
  resetTargetInputElement,
  syncRangeSliderToTarget,
  type TargetAxisSnapshot,
} from '../../src/ui/target-input.ts';

const ROOT = process.cwd();
const BNB_ID = CANONICAL_BSC_ASSETS.BNB.assetId;
const USDC_ID = CANONICAL_BSC_ASSETS.USDC.assetId;

async function createSyntheticSignedQuote(
  sentReq: FixedQuoteRequestBody,
  overrides?: {
    timestamp?: string;
    minAmountOut?: string;
    amountOut?: string;
    quoteRequest?: Record<string, unknown>;
    quoteExtra?: Record<string, unknown>;
  },
): Promise<{ response: Record<string, unknown>; testPubKeyStr: string }> {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: 'Ed25519' },
    false,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', kp.publicKey));
  const testPubKeyStr = `ed25519:${base58Encode(rawPub)}`;

  const timestamp = overrides?.timestamp ?? new Date(1_766_000_000_000).toISOString();
  const baseResponse: Record<string, unknown> = {
    correlationId: 'test-corr-id',
    timestamp,
    signature: '',
    quoteRequest: overrides?.quoteRequest ?? {
      ...sentReq,
      depositMode: 'SIMPLE',
      quoteWaitingTimeMs: 0,
      insured: false,
      appFees: [],
    },
    quote: {
      amountIn: sentReq.amount,
      amountInFormatted: '0.1',
      amountInUsd: '43.60',
      minAmountIn: sentReq.amount,
      amountOut: overrides?.amountOut ?? '43673000000000000000',
      amountOutFormatted: '43.673',
      amountOutUsd: '43.67',
      minAmountOut: overrides?.minAmountOut ?? '43455000000000000000',
      ...(overrides?.quoteExtra ?? {}),
    },
  };

  const hash = quoteHash(baseResponse as unknown as OneClickQuoteResponse);
  const sigBytes = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      { name: 'Ed25519' },
      kp.privateKey,
      new TextEncoder().encode(hash),
    ),
  );
  baseResponse['signature'] = `ed25519:${base58Encode(sigBytes)}`;
  return { response: baseResponse, testPubKeyStr };
}

test('T39: valid signature produces identical quoteHash across reordered JSON keys', async () => {
  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  const { response, testPubKeyStr } = await createSyntheticSignedQuote(req);
  const originalHash = quoteHash(response as unknown as OneClickQuoteResponse);

  // Reverse key order inside quoteRequest and quote
  const reordered = {
    signature: response['signature'],
    quote: Object.fromEntries(Object.entries(response['quote'] as object).reverse()),
    quoteRequest: Object.fromEntries(Object.entries(response['quoteRequest'] as object).reverse()),
    timestamp: response['timestamp'],
    correlationId: response['correlationId'],
  };
  assert.equal(quoteHash(reordered as unknown as OneClickQuoteResponse), originalHash);
  assert.equal(verifyQuoteSignature(reordered as unknown as OneClickQuoteResponse, testPubKeyStr), true);
});

test('T40: incrementing minAmountOut by +1 breaks signature verification', async () => {
  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  const { response, testPubKeyStr } = await createSyntheticSignedQuote(req);
  const tampered = structuredClone(response);
  const q = tampered['quote'] as Record<string, string>;
  q['minAmountOut'] = (BigInt(q['minAmountOut']!) + 1n).toString();

  assert.equal(verifyQuoteSignature(tampered as unknown as OneClickQuoteResponse, testPubKeyStr), false);
  assert.equal(validateQuoteResponse(req, tampered, now, now).ok, false);
});

test('T41: changing confidentiality alone passes SDK signature but fails strict echo check', async () => {
  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'advanced',
    nowMs: now,
  });
  const { response, testPubKeyStr } = await createSyntheticSignedQuote(req);
  // Tamper confidentiality from advanced -> public after signing
  const tampered = structuredClone(response);
  (tampered['quoteRequest'] as Record<string, unknown>)['confidentiality'] = 'public';

  // SDK signature does not cover confidentiality, so verifyQuoteSignature still returns true
  assert.equal(verifyQuoteSignature(tampered as unknown as OneClickQuoteResponse, testPubKeyStr), true);
  // Our echo invariant check MUST reject it!
  const echoCheck = validateQuoteEchoAndInvariants(req, tampered, now, now);
  assert.equal(echoCheck.ok, false);
  if (!echoCheck.ok) {
    assert.match(echoCheck.reason, /confidentiality/i);
  }
});

test('T42: attacker-supplied public key in response is ignored; only fixed SDK key is accepted', async () => {
  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  const { response, testPubKeyStr } = await createSyntheticSignedQuote(req);
  const withAttackerKey = {
    ...response,
    publicKey: testPubKeyStr,
    managerPublicKey: testPubKeyStr,
  };
  // Passes against testPubKeyStr, MUST FAIL in validateQuoteResponse (uses hardcoded SDK key only)
  assert.equal(verifyQuoteSignature(withAttackerKey as unknown as OneClickQuoteResponse, testPubKeyStr), true);
  const res = validateQuoteResponse(req, withAttackerKey, now, now);
  assert.equal(res.ok, false);
});

test('T43: valid signature for different lot, origin/destination asset, recipient, or refundTo fails request binding', async () => {
  const now = 1_766_000_000_000;
  const sent = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });

  const mismatches: Array<{ label: string; mutated: FixedQuoteRequestBody }> = [
    { label: 'lot amount', mutated: { ...sent, amount: '200000000000000000' } },
    { label: 'originAsset', mutated: { ...sent, originAsset: CANONICAL_BSC_ASSETS.USDT.assetId } },
    { label: 'destinationAsset', mutated: { ...sent, destinationAsset: CANONICAL_BSC_ASSETS.USDT.assetId } },
    { label: 'recipient', mutated: { ...sent, recipient: '0x000000000000000000000000000000000000dEaD' } },
    { label: 'refundTo', mutated: { ...sent, refundTo: '0x000000000000000000000000000000000000dEaD' } },
  ];

  for (const { label, mutated } of mismatches) {
    const { response, testPubKeyStr } = await createSyntheticSignedQuote(mutated);
    assert.equal(
      verifyQuoteSignature(response as unknown as OneClickQuoteResponse, testPubKeyStr),
      true,
      `${label}: synthetic signature should be valid for mutated request`,
    );
    const check = validateQuoteEchoAndInvariants(sent, response, now, now);
    assert.equal(check.ok, false, `${label}: request binding must reject mismatch`);
  }
});

test('T44: non-dry quote request is blocked before send and depositAddress in response is rejected', async () => {
  let called = 0;
  const policy = new NetworkPolicy(async () => {
    called += 1;
    return new Response('{}', { status: 200 });
  });
  await assert.rejects(
    () =>
      policy.requestJson({
        method: 'POST',
        url: `${ONE_CLICK_ORIGIN}/v0/quote`,
        body: { dry: false },
      }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'blocked_non_dry',
  );
  assert.equal(called, 0);

  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  const { response } = await createSyntheticSignedQuote(req, {
    quoteExtra: { depositAddress: '0x1111111111111111111111111111111111111111' },
  });
  const inv = validateQuoteEchoAndInvariants(req, response, now, now);
  assert.equal(inv.ok, false);
  if (!inv.ok) assert.match(inv.reason, /depositAddress/i);
});

test('T45: minAmountOut > amountOut, 0, or NaN is rejected', async () => {
  const now = 1_766_000_000_000;
  const req = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  for (const overrides of [
    { minAmountOut: '50000000000000000000', amountOut: '40000000000000000000' },
    { minAmountOut: '0', amountOut: '40000000000000000000' },
    { minAmountOut: 'NaN', amountOut: '40000000000000000000' },
  ]) {
    const { response } = await createSyntheticSignedQuote(req, overrides);
    assert.equal(validateQuoteEchoAndInvariants(req, response, now, now).ok, false);
  }
});

test('T46: 90s boundary, +6s future timestamp, and 31s observation skew are each stale', () => {
  const base = 1_766_000_000_000;
  const validTiming = {
    quoteTimestampMs: base,
    quoteObservedAtMs: base,
    balanceObservedAtMs: base,
    requestDeadlineMs: base + 600_000,
    sessionExpiresAtMs: base + 900_000,
  };
  assert.equal(evaluateFreshness(validTiming, base + 89_999).fresh, true);
  // Exact 90s boundary -> stale
  const at90 = evaluateFreshness(validTiming, base + 90_000);
  assert.equal(at90.fresh, false);
  assert.equal(at90.reason, 'expired_90s');

  // Future +6s -> stale
  const future = evaluateFreshness({ ...validTiming, quoteTimestampMs: base + 6_000 }, base);
  assert.equal(future.fresh, false);
  assert.equal(future.reason, 'quote_timestamp_future');

  // 31s gap between balance and quote observation -> stale
  const skew = evaluateFreshness({ ...validTiming, balanceObservedAtMs: base + 31_000 }, base + 31_000);
  assert.equal(skew.fresh, false);
  assert.equal(skew.reason, 'observation_skew_30s');
});

test('T47: keyless 401, 403, 429, and network/CORS errors stay strictly separated', async () => {
  const makeProbe = async (handler: () => Promise<Response>) => {
    const policy = new NetworkPolicy(handler);
    return probeConfidentialAccess({
      policy,
      originAsset: BNB_ID,
      destinationAsset: USDC_ID,
      level: 'advanced',
    });
  };

  const p401 = await makeProbe(async () => new Response('{"message":"unauth"}', { status: 401 }));
  assert.equal(p401.kind, 'partner_access_required');
  assert.equal(p401.httpStatus, 401);

  const p403 = await makeProbe(async () => new Response('{"message":"forbidden"}', { status: 403 }));
  assert.equal(p403.kind, 'error');
  if (p403.kind === 'error') {
    assert.equal(p403.errorKind, 'forbidden_403');
    assert.equal(p403.httpStatus, 403);
  }

  const p429 = await makeProbe(
    async () =>
      new Response('{"message":"slow"}', {
        status: 429,
        headers: { 'retry-after': '42' },
      }),
  );
  assert.equal(p429.kind, 'error');
  if (p429.kind === 'error') {
    assert.equal(p429.errorKind, 'rate_limited_429');
    assert.equal(p429.retryAfterSeconds, 42);
  }

  const pCors = await makeProbe(async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(pCors.kind, 'error');
  if (pCors.kind === 'error') {
    assert.equal(pCors.errorKind, 'network_or_cors');
    assert.equal(pCors.httpStatus, null);
  }
});

test('T48: confidential quote failure never auto-falls back to public quote', () => {
  const d = evaluateCover({
    privateBalanceAtomic: 0n,
    quoteMinOutAtomic: parseDecimalToAtomic('43.455', 18)!,
    targetAtomic: parseDecimalToAtomic('43.45', 18)!,
    confidentialUnavailable: true,
  });
  assert.equal(d.status, 'confidential_unavailable');
  assert.equal(d.headline, 'Confidential quote unavailable');
  assert.equal(d.quoteMinOutAtomic, null);
  assert.equal(d.combinedAtomic, null);
});

test('T49: BYO partner key sends X-API-Key (no Bearer) to single quote across cancel, 201 completion, and error with zero leak elsewhere', async () => {
  assert.equal(validatePartnerApiKey('Bearer abc123456789'), null);
  assert.equal(validatePartnerApiKey('short'), null);
  const testKey = 'eyJhbGciOiJIUzI1NiJ9.testpayload.testsig';
  assert.equal(validatePartnerApiKey(testKey), testKey);

  // 1) Error path (401) + tokens/RPC calls alongside must never receive X-API-Key
  const seenError: Array<{ url: string; headers: Record<string, string> }> = [];
  const errPolicy = new NetworkPolicy(async (url, init) => {
    seenError.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
    if (url.endsWith('/v0/tokens')) {
      return new Response(
        JSON.stringify([
          { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
          { blockchain: 'bsc', symbol: 'USDC', assetId: USDC_ID, decimals: 18 },
          { blockchain: 'bsc', symbol: 'USDT', assetId: CANONICAL_BSC_ASSETS.USDT.assetId, decimals: 18 },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{"message":"unauthorized"}', { status: 401 });
  });

  await fetchVerifiedTokens(errPolicy);
  const errProbe = await probeConfidentialAccess({
    policy: errPolicy,
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    level: 'basic',
    partnerApiKey: testKey,
  });
  assert.equal(errProbe.kind, 'partner_access_required');
  assert.equal(seenError.length, 2);
  assert.equal(seenError[0]!.headers['X-API-Key'], undefined, '/v0/tokens must never receive X-API-Key');
  assert.equal(seenError[1]!.url, `${ONE_CLICK_ORIGIN}/v0/quote`);
  assert.equal(seenError[1]!.headers['X-API-Key'], testKey);
  assert.equal(seenError[1]!.headers['Authorization'], undefined);

  // 2) Cancel/abort path: pre-aborted signal sends 0 requests and leaks 0 headers
  const seenCancel: Array<{ url: string; headers: Record<string, string> }> = [];
  const cancelPolicy = new NetworkPolicy(async (url, init) => {
    seenCancel.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
    return new Response('{}', { status: 200 });
  });
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const cancelProbe = await probeConfidentialAccess({
    policy: cancelPolicy,
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    level: 'advanced',
    partnerApiKey: testKey,
    signal: abortCtrl.signal,
  });
  assert.equal(cancelProbe.kind, 'error');
  if (cancelProbe.kind === 'error') {
    assert.equal(cancelProbe.errorKind, 'aborted');
  }
  assert.equal(seenCancel.length, 0);

  // 3) HTTP 201 completion path (even if signature fails against fixed SDK key): single quote call only, no retry/leak
  const seen201: Array<{ url: string; headers: Record<string, string> }> = [];
  const okPolicy = new NetworkPolicy(async (url, init) => {
    seen201.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
    const req = JSON.parse(String(init?.body ?? '{}')) as FixedQuoteRequestBody;
    const { response } = await createSyntheticSignedQuote(req);
    return new Response(JSON.stringify(response), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  });
  const res201 = await probeConfidentialAccess({
    policy: okPolicy,
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    level: 'basic',
    partnerApiKey: testKey,
  });
  assert.equal(seen201.length, 1);
  assert.equal(seen201[0]!.url, `${ONE_CLICK_ORIGIN}/v0/quote`);
  assert.equal(seen201[0]!.headers['X-API-Key'], testKey);
  assert.equal(seen201[0]!.headers['Authorization'], undefined);
  // Synthetic key is rejected by fixed SDK key check, proving no bypass
  assert.equal(res201.kind, 'error');
});

function createMockInput(initialValue = ''): {
  el: HTMLInputElement;
  getStyle: (k: string) => string;
} {
  const et = new EventTarget();
  const styles = new Map<string, string>();
  const el = {
    value: initialValue,
    style: {
      setProperty(k: string, v: string) {
        styles.set(k, v);
      },
      getPropertyValue(k: string) {
        return styles.get(k) ?? '';
      },
    },
    addEventListener: et.addEventListener.bind(et),
    removeEventListener: et.removeEventListener.bind(et),
    dispatchEvent: et.dispatchEvent.bind(et),
  } as unknown as HTMLInputElement;
  return { el, getStyle: (k: string) => styles.get(k) ?? '' };
}

function createMockSlider(initialValue = '1.00'): HTMLInputElement {
  const et = new EventTarget();
  const attrs = new Map<string, string>();
  return {
    min: '0.01',
    max: '100.00',
    step: '0.01',
    value: initialValue,
    disabled: false,
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    addEventListener: et.addEventListener.bind(et),
    removeEventListener: et.removeEventListener.bind(et),
    dispatchEvent: et.dispatchEvent.bind(et),
  } as unknown as HTMLInputElement;
}

function createMockButton(initialText = '', attrsInit: Record<string, string> = {}): HTMLButtonElement {
  const et = new EventTarget();
  const attrs = new Map<string, string>(Object.entries(attrsInit));
  return {
    textContent: initialText,
    disabled: false,
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    addEventListener: et.addEventListener.bind(et),
    removeEventListener: et.removeEventListener.bind(et),
    dispatchEvent: et.dispatchEvent.bind(et),
  } as unknown as HTMLButtonElement;
}

test('T50: 20 real input/arrow edits, Escape revert, and production Reset restore target/axis/slider with zero network requests', async () => {
  let fetches = 0;
  const policy = new NetworkPolicy(async () => {
    fetches += 1;
    return new Response(
      JSON.stringify([
        { blockchain: 'bsc', symbol: 'BNB', assetId: BNB_ID, decimals: 18 },
        { blockchain: 'bsc', symbol: 'USDC', assetId: USDC_ID, decimals: 18 },
        { blockchain: 'bsc', symbol: 'USDT', assetId: CANONICAL_BSC_ASSETS.USDT.assetId, decimals: 18 },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  // Live snapshot call through policy, then mark baseline
  await fetchVerifiedTokens(policy);
  assert.equal(fetches, 1);
  policy.markSnapshotRequestBaseline();
  assert.equal(policy.getRequestsSinceSnapshot(), 0);

  const Q = parseDecimalToAtomic('43.455', 18)!;
  const initialT = parseDecimalToAtomic('43.46', 18)!;
  const targetState: TargetAxisSnapshot = {
    targetAtomic: initialT,
    initialSuggestedTarget: initialT,
    lastCommittedTarget: initialT,
    axisMaxAtomic: computeSnapshotAxisMax(Q, initialT, 18),
    inputRaw: '43.46',
    inputError: null,
    userHasEditedTarget: false,
  };
  const { el: inputEl } = createMockInput('43.46');
  const sliderEl = createMockSlider('43.46');
  const resetBtn = createMockButton('Reset');

  const syncDom = () => {
    inputEl.value = targetState.inputRaw;
    syncRangeSliderToTarget(sliderEl, targetState.axisMaxAtomic, targetState.targetAtomic, 18, true);
  };
  syncDom();
  assert.equal(targetState.axisMaxAtomic, parseDecimalToAtomic('50', 18));
  assert.equal(sliderEl.max, '50.00');
  assert.equal(sliderEl.value, '43.46');

  const handle = attachTargetInputHandlers(inputEl, {
    getDecimals: () => 18,
    getCurrentTarget: () => targetState.targetAtomic,
    getLastCommittedTarget: () => targetState.lastCommittedTarget,
    onValidLiveValue: (raw, atomic) => {
      targetState.inputRaw = raw;
      targetState.inputError = null;
      targetState.userHasEditedTarget = true;
      targetState.targetAtomic = atomic;
      targetState.axisMaxAtomic = computeExpandedAxisMax(targetState.axisMaxAtomic, Q, atomic, 18);
      syncDom();
    },
    onInvalidLiveValue: (raw, msg) => {
      targetState.inputRaw = raw;
      targetState.inputError = msg;
      targetState.userHasEditedTarget = true;
    },
    onStepOrCommit: (atomic) => {
      targetState.inputError = null;
      targetState.userHasEditedTarget = true;
      targetState.targetAtomic = atomic;
      targetState.lastCommittedTarget = atomic;
      targetState.inputRaw = (Number(atomic / centUnit(18)) / 100).toFixed(2);
      targetState.axisMaxAtomic = computeExpandedAxisMax(targetState.axisMaxAtomic, Q, atomic, 18);
      syncDom();
    },
    onRevert: (atomic) => {
      targetState.inputError = null;
      targetState.targetAtomic = atomic;
      targetState.inputRaw = (Number(atomic / centUnit(18)) / 100).toFixed(2);
      targetState.axisMaxAtomic = computeSnapshotAxisMax(Q, atomic, 18);
      syncDom();
    },
  });

  const detachReset = attachResetButtonHandler(resetBtn, () => {
    const restored = applyTargetReset(targetState, Q, 18);
    if (restored !== null) {
      syncDom();
    }
  });

  // 20 real ArrowDown/ArrowUp edits
  for (let i = 0; i < 20; i += 1) {
    const key = i < 15 ? 'ArrowDown' : 'ArrowUp';
    inputEl.dispatchEvent(
      Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
        key,
        shiftKey: false,
        isComposing: false,
        keyCode: key === 'ArrowDown' ? 40 : 38,
      }),
    );
    const dec = evaluateCover({
      privateBalanceAtomic: 0n,
      quoteMinOutAtomic: Q,
      targetAtomic: targetState.targetAtomic,
    });
    assert.ok(dec.status === 'shortfall' || dec.status === 'lot_covers_target');
    assert.equal(policy.getRequestsSinceSnapshot(), 0);
  }
  // Expected after 15 down + 5 up = -10 cents -> 43.36
  assert.equal(targetState.targetAtomic, parseDecimalToAtomic('43.36', 18));
  assert.equal(targetState.lastCommittedTarget, parseDecimalToAtomic('43.36', 18));

  // Uncommitted invalid edit followed by Escape revert
  inputEl.value = '1e2';
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  assert.ok(targetState.inputError !== null);
  inputEl.dispatchEvent(
    Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
      key: 'Escape',
      isComposing: false,
      keyCode: 27,
    }),
  );
  assert.equal(targetState.inputError, null);
  assert.equal(targetState.targetAtomic, parseDecimalToAtomic('43.36', 18));

  // Expand axis to 2T with max target 999999999999.99, then click real Reset button
  inputEl.value = '999999999999.99';
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(targetState.axisMaxAtomic, parseDecimalToAtomic('2000000000000', 18));
  assert.equal(sliderEl.max, '2000000000000.00');

  resetBtn.dispatchEvent(new Event('click', { bubbles: true }));
  assert.equal(targetState.targetAtomic, initialT);
  assert.equal(targetState.lastCommittedTarget, initialT);
  assert.equal(targetState.axisMaxAtomic, parseDecimalToAtomic('50', 18));
  assert.equal(inputEl.value, '43.46');
  assert.equal(sliderEl.max, '50.00');
  assert.equal(sliderEl.value, '43.46');
  assert.equal(
    evaluateCover({ privateBalanceAtomic: 0n, quoteMinOutAtomic: Q, targetAtomic: targetState.targetAtomic }).status,
    'shortfall',
  );
  assert.equal(fetches, 1);
  assert.equal(policy.getRequestsSinceSnapshot(), 0);
  detachReset();
  handle.destroy();
});

test('T51: R=43.45 USDC and quantity=0.1 BNB yields price 434.5 and 12 required schema attributes', () => {
  const R = parseDecimalToAtomic('43.45', 18)!;
  const preview = buildLocalLimitOrderPreview({
    requiredUsdcAtomic: R,
    baseAssetId: BNB_ID,
    quoteAssetId: USDC_ID,
  });
  assert.ok(preview);
  assert.equal(preview.requiredPrice, '434.5');
  const attrs = preview.schemaOnly.data.attributes;
  assert.equal(Object.keys(attrs).length, 12);
  assert.equal(attrs.orderType, 'LIMIT');
  assert.equal(attrs.side, 'SELL');
  assert.equal(attrs.confidentiality, 'basic');
  assert.equal(attrs.quantity, '100000000000000000');

  // Verify order-preview.ts has zero fetch or network module imports (stripping comments)
  const src = readFileSync(join(ROOT, 'src/domain/order-preview.ts'), 'utf8')
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\bfetch\b|src\/net|\.\.\/net/.test(src), false);
});

test('T52: nonzero 9th decimal in limit price rounds UP at 8th decimal, never down', () => {
  // 10000000000000000000n / 3 -> 33.333333333... USDC/BNB for 0.1 BNB lot
  // For R = 10/3 USDC (rounded up to wei): 3.333333333333333334 USDC / 0.1 BNB = 33.33333333333... -> 33.33333334
  const R = 3_333_333_333_333_333_334n;
  const price = formatRequiredLimitPrice(R);
  assert.equal(price, '33.33333334');
});

test('T53: orders, history, deposit/submit, Agent API beta, and arbitrary URLs make 0 network calls', async () => {
  let called = 0;
  const policy = new NetworkPolicy(async () => {
    called += 1;
    return new Response('{}', { status: 200 });
  });

  const blocked = [
    { method: 'POST' as const, url: `${ONE_CLICK_ORIGIN}/v0/orders`, body: {} },
    { method: 'GET' as const, url: `${ONE_CLICK_ORIGIN}/v0/account/history` },
    { method: 'POST' as const, url: `${ONE_CLICK_ORIGIN}/v0/deposit/submit`, body: {} },
    { method: 'POST' as const, url: `${ONE_CLICK_ORIGIN}/v0/agent/swap`, body: {} },
    { method: 'GET' as const, url: 'https://evil.example.com/v0/tokens' },
    { method: 'GET' as const, url: `${ONE_CLICK_ORIGIN}/v0/tokens?leak=1` },
  ];

  for (const req of blocked) {
    await assert.rejects(
      () => policy.requestJson(req),
      (err: unknown) => err instanceof PolicyError && err.kind === 'blocked_endpoint',
    );
  }
  assert.equal(called, 0);
});

test('T54: 302 redirect, oversized stream, HTML error body are aborted and src/ uses zero innerHTML', async () => {
  // 302 redirect
  const redirectPolicy = new NetworkPolicy(
    async () => new Response('', { status: 302, headers: { location: 'https://example.com' } }),
  );
  await assert.rejects(
    () => redirectPolicy.requestJson({ method: 'GET', url: `${ONE_CLICK_ORIGIN}/v0/tokens` }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'redirect_blocked',
  );

  // Oversized response > 256 KiB on balances
  const huge = 'a'.repeat(300 * 1024);
  const oversizePolicy = new NetworkPolicy(
    async () =>
      new Response(huge, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  await assert.rejects(
    () =>
      oversizePolicy.requestJson({
        method: 'GET',
        url: `${ONE_CLICK_ORIGIN}/v0/account/balances`,
      }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'response_too_large',
  );

  // HTML error body
  const htmlPolicy = new NetworkPolicy(
    async () =>
      new Response('<html><body><script>alert(1)</script></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
  );
  await assert.rejects(
    () => htmlPolicy.requestJson({ method: 'GET', url: `${ONE_CLICK_ORIGIN}/v0/tokens` }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'unexpected_html',
  );

  // Structural DOM XSS guard: zero innerHTML or outerHTML or insertAdjacentHTML in src/
  for (const rel of ['src/main.ts', 'src/partner.ts', 'src/ui/rule.ts', 'src/ui/proof.ts']) {
    const code = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), false, rel);
  }
});

test('T55: shared IME composition guard, Enter/Escape/Arrow handling, and dynamic width sizing (P1-5, P2-1)', () => {
  const Q = parseDecimalToAtomic('42.815', 18)!;
  let currentT: bigint | null = parseDecimalToAtomic('42.82', 18)!;
  let committedT: bigint | null = currentT;
  let liveUpdates = 0;
  let commitCount = 0;
  let lastErr: string | null = null;

  const { el: inputEl, getStyle } = createMockInput('42.82');
  const handle = attachTargetInputHandlers(inputEl, {
    getDecimals: () => 18,
    getCurrentTarget: () => currentT,
    getLastCommittedTarget: () => committedT,
    onValidLiveValue: (_raw, atomic) => {
      liveUpdates += 1;
      lastErr = null;
      currentT = atomic;
    },
    onInvalidLiveValue: (_raw, msg) => {
      liveUpdates += 1;
      lastErr = msg;
    },
    onStepOrCommit: (atomic) => {
      commitCount += 1;
      lastErr = null;
      currentT = atomic;
      committedT = atomic;
    },
    onRevert: (atomic) => {
      lastErr = null;
      currentT = atomic;
    },
  });

  // 1) Synthetic input with isComposing=true MUST NOT change verdict before compositionend
  inputEl.value = '20.00';
  inputEl.dispatchEvent(Object.assign(new Event('input', { bubbles: true }), { isComposing: true }));
  assert.equal(liveUpdates, 0, 'isComposing input must not trigger verdict evaluation');
  assert.equal(
    evaluateCover({ privateBalanceAtomic: 0n, quoteMinOutAtomic: Q, targetAtomic: currentT }).status,
    'shortfall',
  );

  // 2) compositionstart -> input -> compositionend evaluates finalized string exactly once
  inputEl.dispatchEvent(new Event('compositionstart'));
  assert.equal(handle.isComposing(), true);
  inputEl.value = '20.00';
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(liveUpdates, 0, 'input during compositionstart..compositionend must defer');
  inputEl.dispatchEvent(new Event('compositionend'));
  assert.equal(handle.isComposing(), false);
  assert.equal(liveUpdates, 1, 'compositionend must evaluate finalized value once');
  assert.equal(currentT, parseDecimalToAtomic('20.00', 18));
  assert.equal(
    evaluateCover({ privateBalanceAtomic: 0n, quoteMinOutAtomic: Q, targetAtomic: currentT }).status,
    'lot_covers_target',
  );

  // 3) Enter commits current value; Shift+ArrowUp steps +1.00; Escape reverts to last committed
  const enterEvt = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
  });
  Object.defineProperty(enterEvt, 'timeStamp', { value: 10_000 });
  inputEl.dispatchEvent(enterEvt);
  assert.equal(commitCount, 1);
  assert.equal(committedT, parseDecimalToAtomic('20.00', 18));

  inputEl.value = '999999999999.99';
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(getStyle('--target-ch'), '16', 'Max 15-char input expands --target-ch to 16');
  assert.equal(currentT, parseDecimalToAtomic('999999999999.99', 18));

  const escEvt = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'Escape',
    isComposing: false,
    keyCode: 27,
  });
  Object.defineProperty(escEvt, 'timeStamp', { value: 10_200 });
  inputEl.dispatchEvent(escEvt);
  assert.equal(currentT, parseDecimalToAtomic('20.00', 18));
  assert.equal(lastErr, null);

  handle.destroy();
});

test('T56: real CSS-pixel loupe magnification matches getScreenCTM() formula across viewports and hides magnification when <= 1x (P1-1)', () => {
  const C = parseDecimalToAtomic('42.815', 18)!;
  const T = parseDecimalToAtomic('42.82', 18)!;
  const axis = parseDecimalToAtomic('50', 18)!;

  // Exact 4 viewport CTM scales observed in Chrome audit (span 42.80–42.84 = 0.04 USDC)
  const cases = [
    { label: '1440x900', mainScale: 1.01384, loupeScale: 1.15316, expected: 376 },
    { label: '1366x768', mainScale: 0.91036, loupeScale: 1.15316, expected: 419 },
    { label: '390x844', mainScale: 0.40694, loupeScale: 1.27409, expected: 1035 },
    { label: '360x800', mainScale: 0.37198, loupeScale: 1.15316, expected: 1025 },
  ];

  for (const c of cases) {
    const loupe = computeLoupeGeometry({
      combinedAtomic: C,
      targetAtomic: T,
      axisMaxAtomic: axis,
      mainTrackCssPx: MAIN_TRACK_WIDTH * c.mainScale,
      loupeTrackCssPx: LOUPE_TRACK_WIDTH * c.loupeScale,
    });
    assert.equal(loupe.visible, true, c.label);
    assert.equal(loupe.isMagnified, true, c.label);
    assert.equal(loupe.magnification, c.expected, `${c.label}: expected ${c.expected}x`);
    assert.ok(loupe.caption.includes(`${c.expected}×`), `${c.label}: caption "${loupe.caption}"`);
  }

  // When actual CSS pixel ratio <= 1x, magnification notation must be hidden (never force 2x)
  const nonMag = computeLoupeGeometry({
    combinedAtomic: parseDecimalToAtomic('0.50', 18)!,
    targetAtomic: parseDecimalToAtomic('0.55', 18)!,
    axisMaxAtomic: parseDecimalToAtomic('1', 18)!,
    mainTrackCssPx: 1000,
    loupeTrackCssPx: 100,
  });
  if (nonMag.visible) {
    assert.equal(nonMag.isMagnified, false);
    assert.ok(nonMag.magnification <= 1);
    assert.equal(nonMag.caption.includes('×'), false);
    assert.equal(nonMag.caption.includes('Magnified'), false);
  }
});

test('T57: reduced-motion disables movement transitions (0ms) and forced-colors/shapes remain clear', () => {
  const css = readFileSync(join(ROOT, 'src/styles/app.css'), 'utf8');
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.ok(css.includes('transition: none'));
  assert.ok(css.includes('forced-colors: active'));
});

test('P1-6 & P1-7 & P1-8 & P1-9 regressions: 429 fallback, partner idle expiry scheduler, accurate disclosures, and stalled-body timeout', { timeout: 15000 }, async () => {
  // P1-6: 429 Retry-After parsing + 60s fallback when header absent
  const errWithHeader = classifyHttpStatus(429, '2');
  assert.equal(errWithHeader.kind, 'rate_limited_429');
  assert.equal(errWithHeader.retryAfterSeconds, 2);

  const errNoHeader = classifyHttpStatus(429, null);
  assert.equal(errNoHeader.kind, 'rate_limited_429');
  assert.equal(errNoHeader.retryAfterSeconds, DEFAULT_RETRY_AFTER_SEC);
  assert.equal(DEFAULT_RETRY_AFTER_SEC, 60);

  // P1-7: Partner idle expiry scheduler fires at expiry and cancels cleanly on wipe/rerun
  let nowMs = 1_000_000;
  let scheduledCb: (() => void) | null = null;
  let scheduledDelay = -1;
  let clearedCount = 0;
  const fakeTimerToken = 42 as unknown as ReturnType<typeof setTimeout>;
  const scheduler = new FreshnessExpiryScheduler({
    now: () => nowMs,
    setTimeout: (cb, ms) => {
      scheduledCb = cb;
      scheduledDelay = ms;
      return fakeTimerToken;
    },
    clearTimeout: () => {
      clearedCount += 1;
      scheduledCb = null;
    },
  });

  let expiredFires = 0;
  scheduler.schedule(nowMs + 5000, () => {
    expiredFires += 1;
  });
  assert.equal(scheduler.hasPending(), true);
  assert.equal(scheduledDelay, 5015);

  // Cancelling prevents firing
  scheduler.cancel();
  assert.equal(scheduler.hasPending(), false);
  assert.equal(clearedCount, 1);

  // Re-scheduling and letting timer fire triggers onExpire once
  scheduler.schedule(nowMs + 2000, () => {
    expiredFires += 1;
  });
  assert.ok(scheduledCb !== null);
  (scheduledCb as () => void)();
  assert.equal(expiredFires, 1);
  assert.equal(scheduler.hasPending(), false);

  // P1-8: Precheck and wallet disclosures accurately describe 1Click auth/refresh/balance calls
  const indexHtml = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('authentication'), 'index.html must disclose 1Click authentication');
  assert.ok(indexHtml.includes('token refresh'), 'index.html must disclose token refresh');
  assert.ok(indexHtml.includes('private balance read'), 'index.html must disclose balance read');
  assert.ok(indexHtml.includes('reserve target is never sent'), 'index.html must isolate target privacy');
  assert.equal(indexHtml.includes('sends only the fixed'), false, 'index.html must drop inaccurate "only" claim');

  const proofSrc = readFileSync(join(ROOT, 'src/ui/proof.ts'), 'utf8');
  assert.ok(
    proofSrc.includes('sent to 1Click for authentication, refresh, and balance reads'),
    'proof.ts must disclose sending tokens to 1Click',
  );
  assert.equal(
    proofSrc.includes('Access tokens expire automatically and never leave this tab'),
    false,
    'proof.ts must not claim tokens never leave tab',
  );
  assert.equal(
    formatFreshnessText({ fresh: true, reason: null, expiresAtMs: 0, remainingMs: 42_100 }),
    '43s remaining (90s policy)',
  );

  // P1-9: Stalled response body after 200 headers MUST time out & cancel reader (short 80ms timeout)
  let streamCancelled = false;
  const stalledPolicy = new NetworkPolicy(async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        // Never close stream -> simulates stalled body after headers
      },
      cancel() {
        streamCancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const t0 = Date.now();
  await assert.rejects(
    () =>
      stalledPolicy.requestJson({
        method: 'POST',
        url: `${FASTNEAR_RPC_ORIGIN}/`,
        body: { jsonrpc: '2.0', id: 1, method: 'query', params: {} },
        timeoutMs: 80,
      }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'timeout',
  );
  assert.ok(Date.now() - t0 < 2000, 'Stalled body timeout must abort quickly');
  assert.equal(streamCancelled, true, 'Stalled stream reader must be cancelled on timeout');

  // External AbortSignal also aborts stalled body read cleanly
  let abortCancelled = false;
  const abortPolicy = new NetworkPolicy(async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        abortCancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const extAbort = new AbortController();
  setTimeout(() => extAbort.abort(), 50);
  await assert.rejects(
    () =>
      abortPolicy.requestJson({
        method: 'GET',
        url: `${ONE_CLICK_ORIGIN}/v0/tokens`,
        signal: extAbort.signal,
        timeoutMs: 5000,
      }),
    (err: unknown) => err instanceof PolicyError && err.kind === 'aborted',
  );
  assert.equal(abortCancelled, true, 'Stalled stream reader must be cancelled on external abort');
});

test('T58: pagehide/pageshow/visibilitychange/wallet-change wipes exist and zero persistent storage is used', () => {
  for (const rel of ['src/main.ts', 'src/partner.ts']) {
    const code = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(code.includes('visibilitychange'), rel);
    assert.ok(code.includes('pagehide'), rel);
    assert.ok(code.includes('pageshow'), rel);
    assert.ok(code.includes('rulerView.reset()'), rel);
    assert.ok(code.includes('clearProofPanel('), rel);
    assert.equal(/localStorage|sessionStorage|document\.cookie|indexedDB/.test(code), false, rel);
  }
  const mainSrc = readFileSync(join(ROOT, 'src/main.ts'), 'utf8');
  assert.ok(mainSrc.includes('accountsChanged'));
  assert.ok(mainSrc.includes('chainChanged'));
  assert.ok(mainSrc.includes('state.catalog = null'));
});

test('T59: per-path CSP headers in public/_headers (never /*) and wrangler.jsonc static assets contract', () => {
  const headers = readFileSync(join(ROOT, 'public/_headers'), 'utf8');
  assert.equal(/^\/\*\s*$/m.test(headers), false);
  for (const path of ['/', '/index.html', '/partner/', '/partner/index.html']) {
    assert.ok(headers.includes(`\n${path}\n`) || headers.startsWith(`${path}\n`), `missing ${path}`);
  }
  assert.ok(headers.includes("default-src 'none'"));
  assert.ok(headers.includes('connect-src https://1click.chaindefuser.com https://free.rpc.fastnear.com'));
  assert.ok(headers.includes("frame-ancestors 'none'"));
  assert.ok(headers.includes('Cache-Control: no-store'));

  const wrangler = JSON.parse(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'));
  assert.equal(wrangler.assets.directory, './dist');
  assert.equal(wrangler.assets.not_found_handling, 'none');
  assert.equal(wrangler.main, undefined);
  assert.equal(wrangler.account_id, undefined);
});

test('T60: anonymous summary exposes zero amounts, identifiers, hashes, or secrets', () => {
  const summary = buildAnonymousSummary({
    balance: {
      availableAtomic: 123_450_000_000_000_000_000n,
      observedAtMs: 1_766_000_000_000,
      refreshedBeforeRead: true,
      sessionExpiresAtMs: 1_766_000_900_000,
      mode: 'ephemeral',
      entryCount: 1,
    },
    balanceError: null,
    simulation: {
      verified: true,
      intentHash: 'SECRET_INTENT_HASH_999',
      version: '0.4.3',
      saltUsed: '252812b3',
      signerIdA: 'deadbeef'.repeat(8),
      nonceA: 'secret-nonce-A',
    },
    simulationError: null,
    quote: {
      confidentiality: 'public',
      modeSource: 'Requested via HTTPS',
      quoteHash: 'SECRET_QUOTE_HASH_888',
      timestampIso: '2026-12-18T00:00:00.000Z',
      timestampMs: 1_766_000_000_000,
      observedAtMs: 1_766_000_000_000,
      requestDeadlineMs: 1_766_000_600_000,
      amountInAtomic: 100_000_000_000_000_000n,
      amountOutAtomic: 43_673_000_000_000_000_000n,
      minAmountOutAtomic: 43_455_000_000_000_000_000n,
      signatureVerified: true,
    },
    quoteError: null,
    advancedProbe: {
      level: 'advanced',
      kind: 'partner_access_required',
      httpStatus: 401,
      summary: 'Advanced quote · HTTP 401 · Partner access required',
    },
    basicProbe: null,
    catalog: null,
    decision: evaluateCover({
      privateBalanceAtomic: 123_450_000_000_000_000_000n,
      quoteMinOutAtomic: 43_455_000_000_000_000_000n,
      targetAtomic: 150_000_000_000_000_000_000n,
    }),
    freshness: null,
    targetEditNetworkRequests: 0,
    isPartnerPage: false,
    activeQuoteMode: 'public',
  });

  for (const forbidden of [
    '123.45',
    '43.455',
    '150',
    'SECRET_INTENT_HASH',
    'SECRET_QUOTE_HASH',
    'deadbeef',
    'secret-nonce',
    '0x',
  ]) {
    assert.equal(summary.includes(forbidden), false, `anonymous summary leaked ${forbidden}`);
  }
  assert.ok(summary.includes('HTTP 401'));
  assert.ok(summary.includes('Target adjustment requests: 0'));
});

test('R2 regressions: slider Shift+Arrows/Enter/Escape and per-diagnostic 429 cooldown isolation', () => {
  // 1) Slider Shift+ArrowLeft/Right/Up/Down (±1 USDC with preventDefault) + Enter/Escape
  let currentT: bigint | null = parseDecimalToAtomic('42.72', 18)!;
  let committedT: bigint | null = currentT;
  const sliderEl = createMockSlider('42.72');
  sliderEl.max = '50.00';

  const detachSlider = attachTargetSliderHandlers(sliderEl, {
    getDecimals: () => 18,
    getCurrentTarget: () => currentT,
    getLastCommittedTarget: () => committedT,
    onPreview: (atomic) => {
      currentT = atomic;
      sliderEl.value = (Number(atomic / centUnit(18)) / 100).toFixed(2);
    },
    onStepOrCommit: (atomic) => {
      currentT = atomic;
      committedT = atomic;
      sliderEl.value = (Number(atomic / centUnit(18)) / 100).toFixed(2);
    },
    onRevert: (atomic) => {
      currentT = atomic;
      sliderEl.value = (Number(atomic / centUnit(18)) / 100).toFixed(2);
    },
  });

  const shiftLeft = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'ArrowLeft',
    shiftKey: true,
  });
  sliderEl.dispatchEvent(shiftLeft);
  assert.equal(shiftLeft.defaultPrevented, true, 'Shift+ArrowLeft must preventDefault to avoid double step');
  assert.equal(currentT, parseDecimalToAtomic('41.72', 18));
  assert.equal(committedT, parseDecimalToAtomic('41.72', 18));

  const shiftDown = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'ArrowDown',
    shiftKey: true,
  });
  sliderEl.dispatchEvent(shiftDown);
  assert.equal(shiftDown.defaultPrevented, true);
  assert.equal(currentT, parseDecimalToAtomic('40.72', 18));

  const shiftRight = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'ArrowRight',
    shiftKey: true,
  });
  sliderEl.dispatchEvent(shiftRight);
  assert.equal(shiftRight.defaultPrevented, true);
  assert.equal(currentT, parseDecimalToAtomic('41.72', 18));

  const shiftUp = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'ArrowUp',
    shiftKey: true,
  });
  sliderEl.dispatchEvent(shiftUp);
  assert.equal(shiftUp.defaultPrevented, true);
  assert.equal(currentT, parseDecimalToAtomic('42.72', 18));

  // Uncommitted slider input preview reverted by Escape
  sliderEl.value = '30.00';
  sliderEl.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(currentT, parseDecimalToAtomic('30.00', 18));
  assert.equal(committedT, parseDecimalToAtomic('42.72', 18));

  const esc = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' });
  sliderEl.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(currentT, parseDecimalToAtomic('42.72', 18));

  // Slider preview committed by Enter
  sliderEl.value = '35.50';
  sliderEl.dispatchEvent(new Event('input', { bubbles: true }));
  const enter = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter' });
  sliderEl.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.equal(committedT, parseDecimalToAtomic('35.50', 18));
  detachSlider();

  // 2) Per-diagnostic 429 cooldown tracker (basic & advanced tracked independently)
  const tracker = new DiagnosticCooldownTracker();
  const baseNow = 1_766_000_000_000;
  tracker.block('basic', 2, baseNow);
  assert.equal(tracker.isBlocked('basic', baseNow + 1000), true);
  assert.equal(tracker.getRemainingSec('basic', baseNow + 1000), 1);
  assert.equal(tracker.isBlocked('advanced', baseNow + 1000), false);

  // Missing Retry-After defaults to 60s
  tracker.block('advanced', null, baseNow);
  assert.equal(tracker.getRemainingSec('advanced', baseNow), 60);
  assert.equal(tracker.isBlocked('basic', baseNow + 2001), false);
  assert.equal(tracker.getRemainingSec('basic', baseNow + 2001), 0);
  assert.equal(tracker.isBlocked('advanced', baseNow + 2001), true);
  assert.equal(tracker.getRemainingSec('advanced', baseNow + 2001), 58);
  assert.equal(tracker.isBlocked('advanced', baseNow + 60_001), false);

  // Surgical proof button updater reflects cooldowns and re-enables cleanly at 0s
  const basicBtn = createMockButton('Check basic access', { 'data-diagnostic-btn': 'basic' });
  const advBtn = createMockButton('Try confidential quote', {
    'data-diagnostic-btn': 'advanced',
    'data-idle-label': 'Try confidential quote',
  });
  const mockContainer = {
    querySelector(sel: string) {
      if (sel === '[data-diagnostic-btn="basic"]') return basicBtn;
      if (sel === '[data-diagnostic-btn="advanced"]') return advBtn;
      return null;
    },
  } as unknown as HTMLElement;

  updateProofDiagnosticCooldowns(mockContainer, {
    basicRemainingSec: 2,
    advancedRemainingSec: 0,
  });
  assert.equal(basicBtn.disabled, true);
  assert.equal(basicBtn.textContent, 'Retry basic access in 2s');
  assert.equal(advBtn.disabled, false);
  assert.equal(advBtn.textContent, 'Try confidential quote');

  updateProofDiagnosticCooldowns(mockContainer, {
    basicRemainingSec: 0,
    advancedRemainingSec: 59,
  });
  assert.equal(basicBtn.disabled, false);
  assert.equal(basicBtn.textContent, 'Check basic access');
  assert.equal(advBtn.disabled, true);
  assert.equal(advBtn.textContent, 'Retry confidential quote in 59s');
});

test('R3 P1-1 regression: diagnostic probe sequence/abort lock and cross-button disable sync', () => {
  const tracker = new DiagnosticProbeTracker();
  assert.equal(tracker.isBusy(), false);
  assert.equal(tracker.isBusy('basic'), false);
  assert.equal(tracker.isBusy('advanced'), false);

  // Starting basic locks both basic & cross-starting advanced
  const basic1 = tracker.begin('basic');
  assert.ok(basic1 !== null);
  assert.equal(basic1.seq, 1);
  assert.equal(basic1.signal.aborted, false);
  assert.equal(tracker.isBusy('basic'), true);
  assert.equal(tracker.isBusy('advanced'), false);
  assert.equal(tracker.isBusy(), true);
  assert.equal(tracker.isCurrent('basic', basic1.seq), true);
  assert.equal(tracker.begin('advanced'), null, 'must block cross-starting advanced while basic is busy');
  assert.equal(tracker.begin('basic'), null, 'must block overlapping basic probe');

  // abortAll bumps both sequences, aborts active controller, and clears busy immediately
  tracker.abortAll();
  assert.equal(basic1.signal.aborted, true, 'abortAll must abort active basic probe');
  assert.equal(tracker.isBusy(), false);
  assert.equal(tracker.isBusy('basic'), false);
  assert.equal(tracker.isCurrent('basic', basic1.seq), false);
  assert.equal(tracker.getSequence('basic'), 2);
  assert.equal(tracker.getSequence('advanced'), 1);

  // Starting a new advanced probe after abortAll must NOT be clobbered by stale basic1 finish
  const adv1 = tracker.begin('advanced');
  assert.ok(adv1 !== null);
  assert.equal(adv1.seq, 2);
  assert.equal(tracker.finish('basic', basic1.seq), false, 'stale basic finish must be ignored');
  assert.equal(tracker.isBusy('advanced'), true);
  assert.equal(tracker.isCurrent('advanced', adv1.seq), true);

  // Normal finish clears busy and controller cleanly
  assert.equal(tracker.finish('advanced', adv1.seq), true);
  assert.equal(tracker.isBusy(), false);
  assert.equal(tracker.isBusy('advanced'), false);
  assert.equal(tracker.finish('advanced', adv1.seq), true); // idempotent for same seq when idle

  // Button lock sync preserves busy & countdown labels while disabling Return to public quote & wallet
  const basicBtn = createMockButton('Check basic access', { 'data-diagnostic-btn': 'basic' });
  const advBtn = createMockButton('Retry confidential quote', {
    'data-diagnostic-btn': 'advanced',
    'data-idle-label': 'Retry confidential quote',
  });
  const pubBtn = createMockButton('Return to public quote', { 'data-diagnostic-btn': 'public' });
  const walletBtn = createMockButton('Connect EVM wallet (read-only)', {
    'data-focus-key': 'connect-wallet',
  });
  const container = {
    querySelector(sel: string) {
      if (sel === '[data-diagnostic-btn="basic"]') return basicBtn;
      if (sel === '[data-diagnostic-btn="advanced"]') return advBtn;
      if (sel === '[data-diagnostic-btn="public"]') return pubBtn;
      if (sel === '[data-focus-key="connect-wallet"]') return walletBtn;
      return null;
    },
  } as unknown as HTMLElement;

  // Case 1: basic busy while advanced has active cooldown -> preserves countdown, disables public & wallet
  updateProofDiagnosticCooldowns(container, {
    basicRemainingSec: 0,
    advancedRemainingSec: 2,
    publicRemainingSec: 0,
    basicBusy: true,
    advancedBusy: false,
    flowLoading: false,
  });
  assert.equal(basicBtn.disabled, true);
  assert.equal(basicBtn.textContent, 'Checking basic access…');
  assert.equal(advBtn.disabled, true);
  assert.equal(advBtn.textContent, 'Retry confidential quote in 2s');
  assert.equal(pubBtn.disabled, true);
  assert.equal(pubBtn.textContent, 'Return to public quote');
  assert.equal(walletBtn.disabled, true);

  // Case 2: advanced busy during loading branch -> shows Requesting confidential quote…, disables basic/public/wallet
  updateProofDiagnosticCooldowns(container, {
    basicRemainingSec: 0,
    advancedRemainingSec: 0,
    publicRemainingSec: 0,
    basicBusy: false,
    advancedBusy: true,
    flowLoading: true,
  });
  assert.equal(advBtn.disabled, true);
  assert.equal(advBtn.textContent, 'Requesting confidential quote…');
  assert.equal(basicBtn.disabled, true);
  assert.equal(basicBtn.textContent, 'Check basic access');
  assert.equal(pubBtn.disabled, true);
  assert.equal(pubBtn.textContent, 'Return to public quote');
  assert.equal(walletBtn.disabled, true);

  // Case 3: all unlocked -> all enabled with idle labels
  updateProofDiagnosticCooldowns(container, {
    basicRemainingSec: 0,
    advancedRemainingSec: 0,
    publicRemainingSec: 0,
    basicBusy: false,
    advancedBusy: false,
    flowLoading: false,
  });
  assert.equal(basicBtn.disabled, false);
  assert.equal(basicBtn.textContent, 'Check basic access');
  assert.equal(advBtn.disabled, false);
  assert.equal(advBtn.textContent, 'Retry confidential quote');
  assert.equal(pubBtn.disabled, false);
  assert.equal(pubBtn.textContent, 'Return to public quote');
  assert.equal(walletBtn.disabled, false);
});

test('R4 P1-1 / T58 regression: target input/slider reset, proof panel clear, and ruler reset block stale redraws', () => {
  // 1) Target input reset clears value, defaultValue, value attr, composition state, aria-invalid, and width
  const inputAttrs = new Map<string, string>([
    ['value', '1234.56'],
    ['aria-invalid', 'true'],
  ]);
  const inputTarget = new EventTarget();
  let lastCh = '';
  const mockInput = Object.assign(inputTarget, {
    value: '1234.56',
    defaultValue: '1234.56',
    autocomplete: 'on',
    disabled: true,
    style: {
      setProperty(name: string, value: string) {
        if (name === '--target-ch') lastCh = value;
      },
    },
    setAttribute(name: string, value: string) {
      inputAttrs.set(name, value);
    },
    getAttribute(name: string) {
      return inputAttrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      inputAttrs.delete(name);
    },
  }) as unknown as HTMLInputElement;

  const handle = attachTargetInputHandlers(mockInput, {
    getDecimals: () => 18,
    getCurrentTarget: () => null,
    getLastCommittedTarget: () => null,
    onValidLiveValue: () => {},
    onInvalidLiveValue: () => {},
    onStepOrCommit: () => {},
    onRevert: () => {},
  });

  mockInput.dispatchEvent(new Event('compositionstart'));
  assert.equal(handle.isComposing(), true);

  handle.reset();
  assert.equal(handle.isComposing(), false, 'reset must clear composition state');
  assert.equal(mockInput.value, '');
  assert.equal(mockInput.defaultValue, '');
  assert.equal(inputAttrs.has('value'), false);
  assert.equal(mockInput.autocomplete, 'off');
  assert.equal(inputAttrs.get('autocomplete'), 'off');
  assert.equal(inputAttrs.get('aria-invalid'), 'false');
  assert.equal(mockInput.disabled, false);
  assert.equal(lastCh, '8');

  // Standalone resetTargetInputElement behaves identically
  mockInput.value = '999.99';
  mockInput.defaultValue = '999.99';
  inputAttrs.set('aria-invalid', 'true');
  resetTargetInputElement(mockInput);
  assert.equal(mockInput.value, '');
  assert.equal(mockInput.defaultValue, '');
  assert.equal(inputAttrs.get('aria-invalid'), 'false');
  handle.destroy();

  // 2) Range slider reset restores neutral bounds/value and strips stale aria-valuenow / aria-valuetext
  const sliderAttrs = new Map<string, string>([
    ['aria-valuenow', '1234.56'],
    ['aria-valuetext', '1234.56 USDC'],
  ]);
  const mockSlider = {
    min: '0.01',
    max: '2000.00',
    step: '0.01',
    value: '1234.56',
    defaultValue: '1234.56',
    disabled: true,
    setAttribute(name: string, value: string) {
      sliderAttrs.set(name, value);
    },
    getAttribute(name: string) {
      return sliderAttrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      sliderAttrs.delete(name);
    },
  } as unknown as HTMLInputElement;

  resetRangeSliderElement(mockSlider);
  assert.equal(mockSlider.min, '0.01');
  assert.equal(mockSlider.max, '2.00');
  assert.equal(mockSlider.step, '0.01');
  assert.equal(mockSlider.value, '0.01');
  assert.equal(mockSlider.defaultValue, '0.01');
  assert.equal(mockSlider.disabled, false);
  assert.equal(sliderAttrs.has('aria-valuenow'), false);
  assert.equal(sliderAttrs.has('aria-valuetext'), false);

  // 3) clearProofPanel resets open disclosures, blanks copy feedback, and empties children
  const mockDet = { open: true } as unknown as HTMLDetailsElement;
  const mockFeedback = { textContent: 'Anonymous summary copied' } as unknown as HTMLElement;
  let proofReplaced = false;
  const mockProof = {
    querySelectorAll(sel: string) {
      if (sel.includes('details')) return [mockDet];
      if (sel.includes('copy-feedback')) return [mockFeedback];
      return [];
    },
    replaceChildren() {
      proofReplaced = true;
    },
  } as unknown as HTMLElement;

  clearProofPanel(mockProof);
  assert.equal(mockDet.open, false);
  assert.equal(mockFeedback.textContent, '');
  assert.equal(proofReplaced, true);

  // 4) CalibratedRulerView.reset() clears cached lastRenderInput, hosts, caption, and blocks resize redraws
  const stageAttrs = new Map<string, string>([['data-loupe', 'visible']]);
  let mainHostCleared = 0;
  let loupeHostCleared = 0;
  const rulerStage = {
    setAttribute(k: string, v: string) {
      stageAttrs.set(k, v);
    },
  } as unknown as HTMLElement;
  const mainHost = Object.assign(new EventTarget(), {
    replaceChildren() {
      mainHostCleared += 1;
    },
    hasPointerCapture: () => false,
    releasePointerCapture: () => {},
  }) as unknown as HTMLElement;
  const loupePanel = { hidden: false } as unknown as HTMLElement;
  const loupeCaption = { textContent: 'Magnified detail · 400× · 42.90–43.00 USDC' } as unknown as HTMLElement;
  const loupeHost = {
    replaceChildren() {
      loupeHostCleared += 1;
    },
  } as unknown as HTMLElement;

  const ruler = new CalibratedRulerView(rulerStage, mainHost, loupePanel, loupeCaption, loupeHost, {
    onDragStart: () => {},
    onTargetPreview: () => {},
    onTargetCommit: () => {},
  });
  ruler.reset();
  assert.equal(mainHostCleared, 1);
  assert.equal(loupeHostCleared, 1);
  assert.equal(loupeCaption.textContent, '');
  assert.equal(loupePanel.hidden, true);
  assert.equal(stageAttrs.get('data-loupe'), 'hidden');
  assert.equal(ruler.getMainSvg(), null);
  assert.equal(ruler.getLoupeSvg(), null);

  // Calling refreshLoupeMagnification after reset must remain a complete no-op
  ruler.refreshLoupeMagnification();
  assert.equal(loupeCaption.textContent, '');
  assert.equal(loupePanel.hidden, true);
  assert.equal(ruler.getLoupeSvg(), null);
  ruler.destroy();
});
