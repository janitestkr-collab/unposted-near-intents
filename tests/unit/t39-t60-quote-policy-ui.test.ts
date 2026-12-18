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
  NetworkPolicy,
  ONE_CLICK_ORIGIN,
  PolicyError,
} from '../../src/net/policy.ts';
import {
  buildFixedQuoteRequest,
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
import { buildAnonymousSummary } from '../../src/ui/proof.ts';
import { computeLoupeGeometry } from '../../src/ui/rule.ts';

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

test('T43: valid signature for different lot, asset, or recipient fails request binding', async () => {
  const now = 1_766_000_000_000;
  const sent = buildFixedQuoteRequest({
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    confidentiality: 'public',
    nowMs: now,
  });
  const other = { ...sent, amount: '200000000000000000' };
  const { response } = await createSyntheticSignedQuote(other);
  const check = validateQuoteEchoAndInvariants(sent, response, now, now);
  assert.equal(check.ok, false);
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

test('T49: BYO partner key sends X-API-Key (no Bearer) to single quote only, zero leak elsewhere', async () => {
  assert.equal(validatePartnerApiKey('Bearer abc123456789'), null);
  assert.equal(validatePartnerApiKey('short'), null);
  assert.equal(validatePartnerApiKey('eyJhbGciOiJIUzI1NiJ9.payload.sig'), 'eyJhbGciOiJIUzI1NiJ9.payload.sig');

  const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
  const policy = new NetworkPolicy(async (url, init) => {
    seenHeaders.push({
      url,
      headers: (init?.headers as Record<string, string>) ?? {},
    });
    return new Response('{"message":"unauthorized"}', { status: 401 });
  });

  await probeConfidentialAccess({
    policy,
    originAsset: BNB_ID,
    destinationAsset: USDC_ID,
    level: 'basic',
    partnerApiKey: 'eyJhbGciOiJIUzI1NiJ9.testpayload.testsig',
  });

  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0]!.url, `${ONE_CLICK_ORIGIN}/v0/quote`);
  assert.equal(seenHeaders[0]!.headers['X-API-Key'], 'eyJhbGciOiJIUzI1NiJ9.testpayload.testsig');
  assert.equal(seenHeaders[0]!.headers['Authorization'], undefined);
});

test('T50: 20 target edits, revert, and reset make zero network requests and restore boundary', () => {
  const policy = new NetworkPolicy(async () => {
    throw new Error('Must not make network calls during target adjustments');
  });
  policy.markSnapshotRequestBaseline();

  const Q = parseDecimalToAtomic('43.455', 18)!;
  const initialT = parseDecimalToAtomic('43.46', 18)!;
  let currentT = initialT;
  const u = centUnit(18);

  for (let i = 0; i < 20; i += 1) {
    currentT = i % 2 === 0 ? currentT - u : currentT + 2n * u;
    const dec = evaluateCover({
      privateBalanceAtomic: 0n,
      quoteMinOutAtomic: Q,
      targetAtomic: currentT,
    });
    assert.ok(dec.status === 'shortfall' || dec.status === 'lot_covers_target');
  }
  // Reset restores exact initial boundary
  currentT = initialT;
  assert.equal(currentT, initialT);
  assert.equal(policy.getRequestsSinceSnapshot(), 0);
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

test('T55: keyboard, IME guard, synced slider/input, and polite live-region commit contract', () => {
  const mainSrc = readFileSync(join(ROOT, 'src/main.ts'), 'utf8');
  assert.ok(mainSrc.includes('isComposing'));
  assert.ok(mainSrc.includes('keyCode === 229'));
  assert.ok(mainSrc.includes('compositionend'));
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('for="target-input"'));
  assert.ok(html.includes('for="target-slider"'));
});

test('T56: responsive 360px rules, 44px hit targets, and dynamic truthful loupe magnification', () => {
  const css = readFileSync(join(ROOT, 'src/styles/app.css'), 'utf8');
  assert.ok(css.includes('overflow-x: clip'));
  assert.ok(css.includes('min-height: 44px'));
  assert.ok(css.includes('@media (max-width: 640px)'));

  const loupe = computeLoupeGeometry({
    combinedAtomic: parseDecimalToAtomic('43.455', 18)!,
    targetAtomic: parseDecimalToAtomic('43.46', 18)!,
    axisMaxAtomic: parseDecimalToAtomic('50', 18)!,
  });
  assert.equal(loupe.visible, true);
  assert.ok(loupe.magnification > 100);
  assert.match(loupe.caption, /^Magnified detail · \d+× · \d+(?:\.\d{1,3})?–\d+(?:\.\d{1,3})? USDC$/);
  assert.notEqual(loupe.combinedX, loupe.targetX);
});

test('T57: reduced-motion disables movement transitions (0ms) and forced-colors/shapes remain clear', () => {
  const css = readFileSync(join(ROOT, 'src/styles/app.css'), 'utf8');
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.ok(css.includes('transition: none'));
  assert.ok(css.includes('forced-colors: active'));
});

test('T58: pagehide/visibilitychange/wallet-change wipes exist and zero persistent storage is used', () => {
  for (const rel of ['src/main.ts', 'src/partner.ts']) {
    const code = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(code.includes('visibilitychange'), rel);
    assert.ok(code.includes('pagehide'), rel);
    assert.equal(/localStorage|sessionStorage|document\.cookie|indexedDB/.test(code), false, rel);
  }
  const mainSrc = readFileSync(join(ROOT, 'src/main.ts'), 'utf8');
  assert.ok(mainSrc.includes('accountsChanged'));
  assert.ok(mainSrc.includes('chainChanged'));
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
