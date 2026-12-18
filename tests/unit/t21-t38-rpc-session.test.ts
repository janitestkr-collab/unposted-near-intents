import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3';
import { CANONICAL_BSC_ASSETS } from '../../src/net/validate.ts';
import { NetworkPolicy, ONE_CLICK_ORIGIN } from '../../src/net/policy.ts';
import {
  buildEmptyIntentPayload,
  buildVersionedNonce,
  bytesToHexLower,
  decodeVersionedNonce,
  generateEphemeralEd25519Key,
  hexToBytes,
  signEmptyIntentRawEd25519,
  simulateEmptyIntentWithKeyA,
  verifyRawEd25519Signature,
  verifySimulationOutput,
} from '../../src/net/rpc.ts';
import {
  hashErc191Message,
  normalizeErc191Signature,
  PrivateSessionManager,
  recoverErc191Address,
  SessionError,
  signEmptyIntentWithErc191Wallet,
  validateAuthenticateResponse,
  type Eip1193Provider,
} from '../../src/net/session.ts';

function encodeRpcInner(inner: Record<string, unknown>, outerLogs: string[] = []): Record<string, unknown> {
  const bytes = Array.from(new TextEncoder().encode(JSON.stringify(inner)));
  return {
    jsonrpc: '2.0',
    id: 'test-1',
    result: {
      result: bytes,
      logs: outerLogs,
    },
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('T21: versioned nonce offsets 0..8 match magic, version 0x00, and 4-byte salt', () => {
  const built = buildVersionedNonce('252812b3', 1_766_000_000_000, new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
  assert.equal(built.rawBytes.byteLength, 32);
  assert.equal(bytesToHexLower(built.rawBytes.subarray(0, 4)), '5628f6c6');
  assert.equal(built.rawBytes[4], 0x00);
  assert.equal(bytesToHexLower(built.rawBytes.subarray(5, 9)), '252812b3');
  assert.ok(built.nonceBase64.endsWith('='));
});

test('T22: decoded versioned nonce stores deadline_ns and start_ns in u64 LE exactly 120s apart', () => {
  const startMs = 1_766_012_345_678;
  const built = buildVersionedNonce('252812b3', startMs, new Uint8Array(7));
  const decoded = decodeVersionedNonce(built.nonceBase64);
  assert.equal(decoded.magicHex, '5628f6c6');
  assert.equal(decoded.version, 0);
  assert.equal(decoded.saltHex, '252812b3');
  assert.equal(decoded.startNs, BigInt(startMs) * 1_000_000n);
  assert.equal(decoded.deadlineNs, BigInt(startMs + 120_000) * 1_000_000n);
  assert.equal(decoded.deadlineNs - decoded.startNs, 120_000_000_000n);
  assert.equal(built.deadlineIso, new Date(startMs + 120_000).toISOString());
});

test('T23: consecutive nonces in same millisecond have independent random 7-byte tails', () => {
  const startMs = 1_766_012_345_678;
  const n1 = buildVersionedNonce('252812b3', startMs);
  const n2 = buildVersionedNonce('252812b3', startMs);
  assert.equal(n1.rawBytes.byteLength, 32);
  assert.equal(n2.rawBytes.byteLength, 32);
  assert.notEqual(
    bytesToHexLower(n1.rawBytes.subarray(25, 32)),
    bytesToHexLower(n2.rawBytes.subarray(25, 32)),
  );
});

test('T24: missing, non-hex, or wrong-length salt refuses nonce/signing', () => {
  for (const badSalt of ['', '252812', '252812b3aa', 'zzzzzzzz', '2528 2b3']) {
    assert.throws(() => buildVersionedNonce(badSalt, 1_766_000_000_000));
  }
});

test('T25: altering whitespace after UTF-8 payload serialization breaks Ed25519 verification', async () => {
  const key = await generateEphemeralEd25519Key();
  const signed = await signEmptyIntentRawEd25519(key, '252812b3', 1_766_000_000_000);
  assert.equal(
    await verifyRawEd25519Signature(signed.payload, signed.public_key, signed.signature),
    true,
  );
  // Adding a space after ':' alters UTF-8 bytes even though JSON semantics are identical
  const reserializedWithSpace = signed.payload.replace(':', ': ');
  assert.equal(
    await verifyRawEd25519Signature(reserializedWithSpace, signed.public_key, signed.signature),
    false,
  );
});

test('T26: non-empty intents array is refused before signing', async () => {
  const key = await generateEphemeralEd25519Key();
  const badPayload = JSON.stringify({
    signer_id: key.signerId,
    verifying_contract: 'intents.near',
    deadline: new Date(1_766_000_120_000).toISOString(),
    nonce: buildVersionedNonce('252812b3', 1_766_000_000_000).nonceBase64,
    intents: [{ intent: 'token_diff', diff: {} }],
  });
  await assert.rejects(
    () => signEmptyIntentRawEd25519(key, '252812b3', 1_766_000_000_000, undefined, badPayload),
    /non-empty intents/i,
  );
});

test('T27: simulation key A and login key B are isolated; key B never touches public RPC', async () => {
  const rpcSeenSigners: string[] = [];
  const authSeenSigners: string[] = [];

  const policy = new NetworkPolicy(async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes('free.rpc.fastnear.com')) {
      const args = JSON.parse(Buffer.from(body.params.args_base64, 'base64').toString('utf8'));
      const signed = args.signed[0];
      const payload = JSON.parse(signed.payload);
      rpcSeenSigners.push(payload.signer_id);
      const inner = {
        intents_executed: [
          { intent_hash: 'hashA123', account_id: payload.signer_id, nonce: payload.nonce },
        ],
        logs: [
          `EVENT_JSON:${JSON.stringify({
            standard: 'dip4',
            version: '0.4.3',
            event: 'intents_executed',
            data: [{ intent_hash: 'hashA123', account_id: payload.signer_id, nonce: payload.nonce }],
          })}`,
        ],
      };
      return makeJsonResponse(encodeRpcInner(inner));
    }
    if (url.endsWith('/v0/auth/authenticate')) {
      const payload = JSON.parse(body.signedData.payload);
      authSeenSigners.push(payload.signer_id);
      return makeJsonResponse(
        { accessToken: 'acc-1', refreshToken: 'ref-1', expiresIn: 900, refreshExpiresIn: 604800 },
        201,
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const sim = await simulateEmptyIntentWithKeyA(policy, '252812b3');
  const session = new PrivateSessionManager();
  const auth = await session.authenticateEphemeral(policy, '252812b3');

  assert.notEqual(sim.signerIdA, auth.signerIdB);
  assert.notEqual(sim.nonceA, auth.nonceB);
  assert.deepEqual(rpcSeenSigners, [sim.signerIdA]);
  assert.deepEqual(authSeenSigners, [auth.signerIdB]);
  assert.ok(!rpcSeenSigners.includes(auth.signerIdB));
});

test('T28: ERC-191 v normalization maps 27->0, 28->1, 0->0, 1->1 and rejects 2', () => {
  const rs = '11'.repeat(32) + '22'.repeat(32);
  const cases: Array<[string, number | null]> = [
    ['1b', 0], // 27
    ['1c', 1], // 28
    ['00', 0],
    ['01', 1],
    ['02', null], // rejected
    ['1d', null], // 29 rejected
  ];
  for (const [vHex, expected] of cases) {
    const res = normalizeErc191Signature(`0x${rs}${vHex}`);
    if (expected === null) {
      assert.equal(res.ok, false, `v=0x${vHex} must be rejected`);
    } else {
      assert.equal(res.ok, true, `v=0x${vHex} must pass`);
      if (res.ok) {
        assert.equal(res.recoveryId, expected);
        assert.equal(res.bytes65[64], expected);
        assert.ok(res.signature.startsWith('secp256k1:'));
      }
    }
  }
});

test('T29: wallet rejection or recovered ERC-191 address mismatch prevents authentication', async () => {
  // 1) Wallet rejects eth_requestAccounts
  const rejectingProvider: Eip1193Provider = {
    async request() {
      throw new Error('User rejected request');
    },
  };
  await assert.rejects(() =>
    signEmptyIntentWithErc191Wallet({ provider: rejectingProvider, saltHex: '252812b3' }),
  );

  // 2) Signed by a different account than selected -> recovery mismatch
  // Synthetic deterministic signature with valid r,s,v=27 recovers some address != claimed address
  const claimedAddr = '0x000000000000000000000000000000000000dead';
  const fakeSigHex = `0x${'01'.repeat(32)}${'02'.repeat(32)}1b`;
  const mismatchProvider: Eip1193Provider = {
    async request({ method }) {
      if (method === 'eth_requestAccounts') return [claimedAddr];
      if (method === 'personal_sign') return fakeSigHex;
      throw new Error('unexpected');
    },
  };
  await assert.rejects(
    () => signEmptyIntentWithErc191Wallet({ provider: mismatchProvider, saltHex: '252812b3' }),
    /does not match/i,
  );

  // Sanity check that recoverErc191Address produces a real 20-byte address and keccak_256 works
  const samplePayload = buildEmptyIntentPayload(
    claimedAddr,
    new Date(1_766_000_120_000).toISOString(),
    buildVersionedNonce('252812b3', 1_766_000_000_000).nonceBase64,
  );
  const norm = normalizeErc191Signature(fakeSigHex);
  assert.equal(norm.ok, true);
  if (norm.ok) {
    const recovered = recoverErc191Address(samplePayload, norm.bytes65);
    assert.ok(recovered && /^0x[0-9a-f]{40}$/.test(recovered));
    assert.notEqual(recovered, claimedAddr);
    assert.equal(hashErc191Message(samplePayload).byteLength, 32);
    assert.equal(keccak_256(hexToBytes('00')).byteLength, 32);
  }
});

test('T30: RPC HTTP 200 with top-level error or result.error fails verification', () => {
  assert.equal(
    verifySimulationOutput({ jsonrpc: '2.0', id: '1', error: { code: -32000, message: 'fail' } }, 'a', 'n').ok,
    false,
  );
  assert.equal(
    verifySimulationOutput({ jsonrpc: '2.0', id: '1', result: { error: 'wasm panic' } }, 'a', 'n').ok,
    false,
  );
});

test('T31: empty outer logs with valid internal DIP-4 logs passes', () => {
  const rpc = encodeRpcInner(
    {
      intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
      logs: [
        `EVENT_JSON:${JSON.stringify({
          standard: 'dip4',
          version: '0.4.3',
          event: 'intents_executed',
          data: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
        })}`,
      ],
    },
    [], // empty outer logs
  );
  const res = verifySimulationOutput(rpc, 'acc1', 'nonce1');
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.intentHash, 'H123');
    assert.equal(res.version, '0.4.3');
  }
});

test('T32: 1-char tamper in intent_hash halts simulation verification', () => {
  const rpc = encodeRpcInner({
    intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
    logs: [
      `EVENT_JSON:${JSON.stringify({
        standard: 'dip4',
        version: '0.4.3',
        event: 'intents_executed',
        data: [{ intent_hash: 'H124', account_id: 'acc1', nonce: 'nonce1' }],
      })}`,
    ],
  });
  assert.equal(verifySimulationOutput(rpc, 'acc1', 'nonce1').ok, false);
});

test('T33: tampered account_id or nonce halts simulation verification', () => {
  const rpc = encodeRpcInner({
    intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
    logs: [
      `EVENT_JSON:${JSON.stringify({
        standard: 'dip4',
        version: '0.4.3',
        event: 'intents_executed',
        data: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
      })}`,
    ],
  });
  assert.equal(verifySimulationOutput(rpc, 'acc2', 'nonce1').ok, false);
  assert.equal(verifySimulationOutput(rpc, 'acc1', 'nonce2').ok, false);
});

test('T34: wrong standard, duplicate event, or missing event halts simulation verification', () => {
  const wrongStd = encodeRpcInner({
    intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
    logs: [
      `EVENT_JSON:${JSON.stringify({
        standard: 'nep141',
        version: '0.4.3',
        event: 'intents_executed',
        data: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
      })}`,
    ],
  });
  assert.equal(verifySimulationOutput(wrongStd, 'acc1', 'nonce1').ok, false);

  const dupEv = encodeRpcInner({
    intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
    logs: [
      `EVENT_JSON:${JSON.stringify({
        standard: 'dip4',
        event: 'intents_executed',
        data: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
      })}`,
      `EVENT_JSON:${JSON.stringify({
        standard: 'dip4',
        event: 'intents_executed',
        data: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
      })}`,
    ],
  });
  assert.equal(verifySimulationOutput(dupEv, 'acc1', 'nonce1').ok, false);

  const missingEv = encodeRpcInner({
    intents_executed: [{ intent_hash: 'H123', account_id: 'acc1', nonce: 'nonce1' }],
    logs: ['unrelated log'],
  });
  assert.equal(verifySimulationOutput(missingEv, 'acc1', 'nonce1').ok, false);
});

test('T35: authenticate accepts HTTP 200 and 201 and rejects incomplete schemas', async () => {
  assert.equal(validateAuthenticateResponse({ accessToken: 'a' }), null);
  assert.equal(
    validateAuthenticateResponse({ accessToken: 'a', refreshToken: 'r', expiresIn: 0, refreshExpiresIn: 10 }),
    null,
  );

  for (const status of [200, 201]) {
    const policy = new NetworkPolicy(async () =>
      makeJsonResponse(
        { accessToken: 'acc', refreshToken: 'ref', expiresIn: 900, refreshExpiresIn: 604800 },
        status,
      ),
    );
    const mgr = new PrivateSessionManager();
    await mgr.authenticateEphemeral(policy, '252812b3');
    assert.equal(mgr.isAuthenticated(), true);
  }

  const badPolicy = new NetworkPolicy(async () => makeJsonResponse({ accessToken: 'only-one' }, 201));
  const mgr2 = new PrivateSessionManager();
  await assert.rejects(() => mgr2.authenticateEphemeral(badPolicy, '252812b3'), SessionError);
});

test('T36: concurrent refresh deduplicates and repeated 401 retries once then wipes', async () => {
  let refreshCount = 0;
  let balanceCalls = 0;

  const policy = new NetworkPolicy(async (url) => {
    if (url === `${ONE_CLICK_ORIGIN}/v0/auth/authenticate`) {
      return makeJsonResponse(
        { accessToken: 'init-acc', refreshToken: 'ref-1', expiresIn: 900, refreshExpiresIn: 604800 },
        201,
      );
    }
    if (url === `${ONE_CLICK_ORIGIN}/v0/auth/refresh`) {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return makeJsonResponse({ accessToken: `refreshed-${refreshCount}`, expiresIn: 900 }, 201);
    }
    if (url === `${ONE_CLICK_ORIGIN}/v0/account/balances`) {
      balanceCalls += 1;
      return makeJsonResponse({ message: 'unauthorized' }, 401);
    }
    throw new Error(`unexpected ${url}`);
  });

  const mgr = new PrivateSessionManager();
  await mgr.authenticateEphemeral(policy, '252812b3');

  // Parallel refresh calls deduplicate to 1 network request
  const [t1, t2] = await Promise.all([
    mgr.refreshAccessToken(policy),
    mgr.refreshAccessToken(policy),
  ]);
  assert.equal(t1, t2);
  assert.equal(refreshCount, 1);

  // Repeated 401 on balances triggers at most 1 additional refresh, then wipes session
  await assert.rejects(
    () => mgr.fetchPrivateBalance(policy, CANONICAL_BSC_ASSETS.USDC.assetId),
    SessionError,
  );
  assert.equal(refreshCount, 2);
  assert.equal(balanceCalls, 2);
  assert.equal(mgr.isAuthenticated(), false);
});

test('T37: expired refreshToken halts and prompts re-authentication', async () => {
  let now = 1_766_000_000_000;
  const policy = new NetworkPolicy(async (url) => {
    if (url.endsWith('/v0/auth/authenticate')) {
      return makeJsonResponse(
        { accessToken: 'acc', refreshToken: 'ref', expiresIn: 60, refreshExpiresIn: 120 },
        201,
      );
    }
    throw new Error('must not call network when refreshToken expired');
  });

  const mgr = new PrivateSessionManager();
  await mgr.authenticateEphemeral(policy, '252812b3', undefined, () => now);
  now += 121_000;

  await assert.rejects(
    () => mgr.refreshAccessToken(policy, undefined, () => now),
    (err: unknown) => err instanceof SessionError && err.code === 'refresh_expired',
  );
  assert.equal(mgr.isAuthenticated(), false);
});

test('T38: late authenticate response arriving after logout cannot restore session', async () => {
  let releaseAuth!: () => void;
  const authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });

  const policy = new NetworkPolicy(async () => {
    await authGate;
    return makeJsonResponse(
      { accessToken: 'late-acc', refreshToken: 'late-ref', expiresIn: 900, refreshExpiresIn: 604800 },
      201,
    );
  });

  const mgr = new PrivateSessionManager();
  const pending = mgr.authenticateEphemeral(policy, '252812b3');
  // User logs out while auth request is in flight
  mgr.wipe();
  releaseAuth();

  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof SessionError && err.code === 'session_wiped',
  );
  assert.equal(mgr.isAuthenticated(), false);
});
