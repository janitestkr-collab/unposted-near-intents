import assert from 'node:assert/strict';
import {
  verifyQuoteSignature,
  type OneClickQuoteResponse,
} from '@defuse-protocol/one-click-sdk-typescript';
import { formatCompactFigure } from '../src/domain/amount.ts';
import { NetworkPolicy, ONE_CLICK_ORIGIN } from '../src/net/policy.ts';
import {
  buildFixedQuoteRequest,
  fetchVerifiedTokens,
  probeConfidentialAccess,
} from '../src/net/quote.ts';
import {
  fetchIntentsSalt,
  simulateEmptyIntentWithKeyA,
} from '../src/net/rpc.ts';
import { PrivateSessionManager } from '../src/net/session.ts';
import { validateQuoteResponse } from '../src/net/validate.ts';

async function main(): Promise<void> {
  const policy = new NetworkPolicy();
  const results: Array<{ id: string; status: string; detail: string }> = [];

  // L02 + L05: Verified BSC tokens + 0.1 BNB -> USDC and 0.1 BNB -> USDT dry quotes + SDK verify & +1 tamper
  const catalog = await fetchVerifiedTokens(policy);
  assert.equal(catalog.bnb.decimals, 18);
  assert.equal(catalog.usdc.decimals, 18);
  assert.equal(catalog.usdt.decimals, 18);

  const pairs = [
    { name: 'USDC', dest: catalog.usdc },
    { name: 'USDT', dest: catalog.usdt },
  ] as const;

  let l05TrueCount = 0;
  let l05FalseCount = 0;
  const pairSummaries: string[] = [];

  for (const pair of pairs) {
    const req = buildFixedQuoteRequest({
      originAsset: catalog.bnb.assetId,
      destinationAsset: pair.dest.assetId,
      confidentiality: 'public',
    });
    const res = await policy.requestJson({
      method: 'POST',
      url: `${ONE_CLICK_ORIGIN}/v0/quote`,
      body: req as unknown as Record<string, unknown>,
    });
    assert.ok(res.status === 200 || res.status === 201, `L02 ${pair.name} HTTP ${res.status}`);

    const validated = validateQuoteResponse(req, res.json, res.receivedAtMs, Date.now());
    assert.equal(
      validated.ok,
      true,
      `L02 ${pair.name} validation failed: ${validated.ok ? '' : validated.reason}`,
    );

    // L05: original passes SDK verifyQuoteSignature; local +1 minAmountOut copy fails without network send
    const rawOk = verifyQuoteSignature(res.json as OneClickQuoteResponse);
    assert.equal(rawOk, true, `L05 original ${pair.name} verifyQuoteSignature must be true`);
    l05TrueCount += 1;

    const reqCountBeforeTamper = policy.getTotalRequestCount();
    const tampered = structuredClone(res.json) as Record<string, unknown>;
    const q = tampered['quote'] as Record<string, string>;
    q['minAmountOut'] = (BigInt(q['minAmountOut']!) + 1n).toString();
    const tamperedOk = verifyQuoteSignature(tampered as unknown as OneClickQuoteResponse);
    assert.equal(tamperedOk, false, `L05 tampered ${pair.name} verifyQuoteSignature must be false`);
    assert.equal(
      policy.getTotalRequestCount(),
      reqCountBeforeTamper,
      'L05 tampered copy must make 0 outbound requests',
    );
    l05FalseCount += 1;

    if (validated.ok) {
      pairSummaries.push(
        `${pair.name} minOut=${formatCompactFigure(validated.quote.minAmountOutAtomic, 18, { maxDecimals: 4 })} (HTTP ${res.status})`,
      );
    }
  }

  results.push({
    id: 'L02',
    status: 'PASS',
    detail: `BSC BNB/USDC/USDT 18-dec verified; ${pairSummaries.join('; ')}; 0 depositAddress`,
  });

  // L03: Live salt + independent key A empty-intent simulation on FastNEAR RPC
  const saltInfo = await fetchIntentsSalt(policy);
  const sim = await simulateEmptyIntentWithKeyA(policy, saltInfo.currentSalt);
  assert.equal(sim.verified, true);
  results.push({
    id: 'L03',
    status: 'PASS',
    detail: `salt=${sim.saltUsed}, DIP-4 v${sim.version ?? 'unknown'} matched intent_hash=${sim.intentHash.slice(0, 12)}…`,
  });

  // L04: Independent key B -> authenticate -> refresh -> balances (with refreshed token)
  const session = new PrivateSessionManager();
  const auth = await session.authenticateEphemeral(policy, saltInfo.currentSalt);
  assert.notEqual(auth.signerIdB, sim.signerIdA, 'Key A and Key B must be isolated');
  assert.notEqual(auth.nonceB, sim.nonceA, 'Nonce A and Nonce B must be isolated');

  const bal = await session.fetchPrivateBalance(policy, catalog.usdc.assetId);
  assert.equal(bal.refreshedBeforeRead, true);
  assert.equal(bal.availableAtomic, 0n);
  session.wipe();
  results.push({
    id: 'L04',
    status: 'PASS',
    detail: `authenticate -> refresh -> balances HTTP 200 (refreshedBeforeRead=true, entries=${bal.entryCount}, P=0)`,
  });

  results.push({
    id: 'L05',
    status: 'PASS',
    detail: `SDK verifyQuoteSignature: ${l05TrueCount} true originals, ${l05FalseCount} false (+1 minAmountOut), 0 tamper sends`,
  });

  // L06: Keyless basic & advanced probes (1 each) — never mark error or unexpected status as PASS
  const basicProbe = await probeConfidentialAccess({
    policy,
    originAsset: catalog.bnb.assetId,
    destinationAsset: catalog.usdc.assetId,
    level: 'basic',
  });
  const advProbe = await probeConfidentialAccess({
    policy,
    originAsset: catalog.bnb.assetId,
    destinationAsset: catalog.usdc.assetId,
    level: 'advanced',
  });

  if (basicProbe.kind === 'error' || advProbe.kind === 'error') {
    const detail = `basic=${basicProbe.kind}(${basicProbe.httpStatus ?? 'err'}); advanced=${advProbe.kind}(${advProbe.httpStatus ?? 'err'})`;
    results.push({ id: 'L06', status: 'FAIL', detail });
    for (const r of results) {
      console.log(`${r.id} [${r.status}] ${r.detail}`);
    }
    throw new Error(`L06 probe failed with error: ${detail}`);
  }

  const l06Both401 =
    basicProbe.kind === 'partner_access_required' &&
    advProbe.kind === 'partner_access_required';
  results.push({
    id: 'L06',
    status: l06Both401 ? 'PASS' : 'CHANGED',
    detail: `basic=${basicProbe.kind} (HTTP ${basicProbe.httpStatus}); advanced=${advProbe.kind} (HTTP ${advProbe.httpStatus})`,
  });
  if (!l06Both401) {
    for (const r of results) {
      console.log(`${r.id} [${r.status}] ${r.detail}`);
    }
    throw new Error('L06 keyless confidential access changed from HTTP 401; review disclosure copy.');
  }

  // L08: Partner BYO key intentionally skipped unless owner supplies a key
  results.push({
    id: 'L08',
    status: 'SKIP',
    detail: 'No partner key supplied; keyless public/auth/simulation path verified.',
  });

  for (const r of results) {
    console.log(`${r.id} [${r.status}] ${r.detail}`);
  }
}

main().catch((err) => {
  console.error('Live smoke FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
