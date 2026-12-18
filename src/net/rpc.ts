import { FASTNEAR_RPC_ORIGIN, NetworkPolicy, PolicyError } from './policy.ts';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx]),
);

const NONCE_MAGIC = new Uint8Array([0x56, 0x28, 0xf6, 0xc6]);
const NONCE_VERSION = 0x00;
const NONCE_LENGTH = 32;
const NONCE_DEADLINE_OFFSET_MS = 120_000;
const SALT_HEX_RE = /^[0-9a-fA-F]{8}$/;

export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }
  const digits: number[] = [0];
  for (let i = leadingZeros; i < bytes.length; i += 1) {
    let carry = bytes[i] ?? 0;
    for (let j = 0; j < digits.length; j += 1) {
      carry += (digits[j] ?? 0) << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += BASE58_ALPHABET[digits[i] ?? 0] ?? '';
  }
  return out;
}

export function base58Decode(input: string): Uint8Array {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Invalid base58 input');
  }
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === '1') {
    leadingZeros += 1;
  }
  const bytes: number[] = [0];
  for (let i = leadingZeros; i < input.length; i += 1) {
    const ch = input[i] ?? '';
    const val = BASE58_MAP.get(ch);
    if (val === undefined) {
      throw new Error(`Invalid base58 character: ${ch}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += (bytes[j] ?? 0) * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const result = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    result[leadingZeros + i] = bytes[bytes.length - 1 - i] ?? 0;
  }
  return result;
}

export function bytesToHexLower(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function isValidSaltHex(saltHex: unknown): saltHex is string {
  return typeof saltHex === 'string' && SALT_HEX_RE.test(saltHex);
}

export interface VersionedNonceResult {
  readonly nonceBase64: string;
  readonly deadlineIso: string;
  readonly startMs: number;
  readonly deadlineMs: number;
  readonly rawBytes: Uint8Array;
}

export function buildVersionedNonce(
  saltHex: string,
  startMs: number,
  random7Bytes?: Uint8Array,
): VersionedNonceResult {
  if (!isValidSaltHex(saltHex)) {
    throw new Error('Invalid salt: must be exactly 8 hex characters.');
  }
  if (!Number.isFinite(startMs) || startMs <= 0) {
    throw new Error('Invalid timestamp for nonce.');
  }
  const roundedStartMs = Math.trunc(startMs);
  const deadlineMs = roundedStartMs + NONCE_DEADLINE_OFFSET_MS;

  const saltBytes = hexToBytes(saltHex);
  const rand = random7Bytes
    ? new Uint8Array(random7Bytes)
    : globalThis.crypto.getRandomValues(new Uint8Array(7));

  if (rand.byteLength !== 7) {
    throw new Error('Random tail for versioned nonce must be 7 bytes.');
  }

  const buf = new Uint8Array(NONCE_LENGTH);
  buf.set(NONCE_MAGIC, 0); // [0..4)
  buf[4] = NONCE_VERSION; // [4]
  buf.set(saltBytes, 5); // [5..9)

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const deadlineNs = BigInt(deadlineMs) * 1_000_000n;
  const startNs = BigInt(roundedStartMs) * 1_000_000n;
  view.setBigUint64(9, deadlineNs, true); // [9..17) u64 LE
  view.setBigUint64(17, startNs, true); // [17..25) u64 LE
  buf.set(rand, 25); // [25..32)

  return {
    nonceBase64: bytesToBase64(buf),
    deadlineIso: new Date(deadlineMs).toISOString(),
    startMs: roundedStartMs,
    deadlineMs,
    rawBytes: buf,
  };
}

export interface DecodedVersionedNonce {
  readonly magicHex: string;
  readonly version: number;
  readonly saltHex: string;
  readonly deadlineNs: bigint;
  readonly startNs: bigint;
  readonly random7: Uint8Array;
}

export function decodeVersionedNonce(nonceBase64: string): DecodedVersionedNonce {
  const bytes = base64ToBytes(nonceBase64);
  if (bytes.byteLength !== NONCE_LENGTH) {
    throw new Error('Decoded nonce must be 32 bytes.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    magicHex: bytesToHexLower(bytes.subarray(0, 4)),
    version: bytes[4] ?? -1,
    saltHex: bytesToHexLower(bytes.subarray(5, 9)),
    deadlineNs: view.getBigUint64(9, true),
    startNs: view.getBigUint64(17, true),
    random7: bytes.slice(25, 32),
  };
}

export function buildEmptyIntentPayload(
  signerId: string,
  deadline: string,
  nonce: string,
): string {
  if (!signerId || !deadline || !nonce) {
    throw new Error('Missing required fields for empty intent payload.');
  }
  return JSON.stringify({
    signer_id: signerId,
    verifying_contract: 'intents.near',
    deadline,
    nonce,
    intents: [],
  });
}

export function assertEmptyIntentsPayload(payload: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error('Intent payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Intent payload must be an object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj['intents']) || obj['intents'].length !== 0) {
    throw new Error('Refusing to sign non-empty intents.');
  }
  if (obj['verifying_contract'] !== 'intents.near') {
    throw new Error('Unexpected verifying_contract in intent payload.');
  }
}

export interface EphemeralEd25519Key {
  readonly keyPair: CryptoKeyPair;
  readonly signerId: string;
  readonly publicKeyStr: string;
}

export async function generateEphemeralEd25519Key(): Promise<EphemeralEd25519Key> {
  const keyPair = (await globalThis.crypto.subtle.generateKey(
    { name: 'Ed25519' },
    false, // private key MUST be non-extractable
    ['sign', 'verify'],
  )) as CryptoKeyPair;

  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey));
  if (rawPub.byteLength !== 32) {
    throw new Error('Unexpected Ed25519 public key length.');
  }
  return {
    keyPair,
    signerId: bytesToHexLower(rawPub),
    publicKeyStr: `ed25519:${base58Encode(rawPub)}`,
  };
}

export interface SignedRawEd25519Intent {
  readonly standard: 'raw_ed25519';
  readonly payload: string;
  readonly public_key: string;
  readonly signature: string;
  readonly nonce: string;
  readonly deadline: string;
  readonly signer_id: string;
}

export async function signEmptyIntentRawEd25519(
  key: EphemeralEd25519Key,
  saltHex: string,
  startMs: number = Date.now(),
  random7Bytes?: Uint8Array,
  overridePayload?: string,
): Promise<SignedRawEd25519Intent> {
  const { nonceBase64, deadlineIso } = buildVersionedNonce(saltHex, startMs, random7Bytes);
  const payload =
    overridePayload ?? buildEmptyIntentPayload(key.signerId, deadlineIso, nonceBase64);

  // Strict guard: never sign executable intents (T26)
  assertEmptyIntentsPayload(payload);

  const payloadBytes = new TextEncoder().encode(payload);
  const sigBuffer = await globalThis.crypto.subtle.sign(
    { name: 'Ed25519' },
    key.keyPair.privateKey,
    payloadBytes,
  );
  const sigBytes = new Uint8Array(sigBuffer);
  if (sigBytes.byteLength !== 64) {
    throw new Error('Unexpected Ed25519 signature length.');
  }

  return {
    standard: 'raw_ed25519',
    payload,
    public_key: key.publicKeyStr,
    signature: `ed25519:${base58Encode(sigBytes)}`,
    nonce: nonceBase64,
    deadline: deadlineIso,
    signer_id: key.signerId,
  };
}

export async function verifyRawEd25519Signature(
  payload: string,
  publicKeyStr: string,
  signatureStr: string,
): Promise<boolean> {
  try {
    if (!publicKeyStr.startsWith('ed25519:') || !signatureStr.startsWith('ed25519:')) {
      return false;
    }
    const pubBytes = base58Decode(publicKeyStr.slice('ed25519:'.length));
    const sigBytes = base58Decode(signatureStr.slice('ed25519:'.length));
    if (pubBytes.byteLength !== 32 || sigBytes.byteLength !== 64) {
      return false;
    }
    const pubKey = await globalThis.crypto.subtle.importKey(
      'raw',
      pubBytes as BufferSource,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const payloadBytes = new TextEncoder().encode(payload);
    return await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' },
      pubKey,
      sigBytes as BufferSource,
      payloadBytes,
    );
  } catch {
    return false;
  }
}

export interface IntentsStateSalt {
  readonly currentSalt: string;
  readonly fee: number | null;
}

let rpcCallCounter = 0;

function nextRpcId(): string {
  rpcCallCounter += 1;
  return `unposted-${rpcCallCounter}`;
}

function decodeRpcResultPayload(rpcJson: unknown): Record<string, unknown> {
  if (!rpcJson || typeof rpcJson !== 'object') {
    throw new Error('RPC response is not an object.');
  }
  const root = rpcJson as Record<string, unknown>;
  if ('error' in root && root['error'] != null) {
    throw new Error('RPC returned a top-level error.');
  }
  const result = root['result'];
  if (!result || typeof result !== 'object') {
    throw new Error('RPC response missing result object.');
  }
  const resultObj = result as Record<string, unknown>;
  if ('error' in resultObj && resultObj['error'] != null) {
    const errText =
      typeof resultObj['error'] === 'string'
        ? resultObj['error']
        : JSON.stringify(resultObj['error']);
    throw new Error(`RPC contract error: ${errText}`);
  }
  const rawBytes = resultObj['result'];
  if (!Array.isArray(rawBytes) || rawBytes.length === 0) {
    throw new Error('RPC result bytes are missing.');
  }
  const u8 = new Uint8Array(rawBytes.length);
  for (let i = 0; i < rawBytes.length; i += 1) {
    const v = rawBytes[i];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) {
      throw new Error('RPC result byte array contains invalid byte.');
    }
    u8[i] = v;
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(u8);
  const inner: unknown = JSON.parse(text);
  if (!inner || typeof inner !== 'object') {
    throw new Error('Decoded RPC result payload is not an object.');
  }
  return inner as Record<string, unknown>;
}

export async function fetchIntentsSalt(
  policy: NetworkPolicy,
  signal?: AbortSignal,
): Promise<IntentsStateSalt> {
  const argsBase64 = bytesToBase64(new TextEncoder().encode(JSON.stringify({ signed: [] })));
  const res = await policy.requestJson({
    method: 'POST',
    url: `${FASTNEAR_RPC_ORIGIN}/`,
    body: {
      jsonrpc: '2.0',
      id: nextRpcId(),
      method: 'query',
      params: {
        request_type: 'call_function',
        finality: 'final',
        account_id: 'intents.near',
        method_name: 'simulate_intents',
        args_base64: argsBase64,
      },
    },
    signal,
  });

  const inner = decodeRpcResultPayload(res.json);
  const state = inner['state'];
  if (!state || typeof state !== 'object') {
    throw new Error('RPC simulate_intents state missing.');
  }
  const stateObj = state as Record<string, unknown>;
  const currentSalt = stateObj['current_salt'];
  if (!isValidSaltHex(currentSalt)) {
    throw new Error('RPC returned invalid current_salt.');
  }
  const fee = typeof stateObj['fee'] === 'number' && Number.isFinite(stateObj['fee'])
    ? stateObj['fee']
    : null;
  return { currentSalt: currentSalt.toLowerCase(), fee };
}

export interface SimulationVerificationResult {
  readonly ok: true;
  readonly intentHash: string;
  readonly accountId: string;
  readonly nonce: string;
  readonly version: string | null;
}

export type SimulationCheckResult =
  | SimulationVerificationResult
  | { readonly ok: false; readonly reason: string };

export function verifySimulationOutput(
  rpcJson: unknown,
  expectedAccountId: string,
  expectedNonce: string,
): SimulationCheckResult {
  let inner: Record<string, unknown>;
  try {
    inner = decodeRpcResultPayload(rpcJson);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Invalid RPC payload.' };
  }

  const executed = inner['intents_executed'];
  if (!Array.isArray(executed) || executed.length !== 1) {
    return { ok: false, reason: 'Expected exactly one intents_executed row.' };
  }
  const row = executed[0];
  if (!row || typeof row !== 'object') {
    return { ok: false, reason: 'Malformed intents_executed entry.' };
  }
  const rowObj = row as Record<string, unknown>;
  const intentHash = rowObj['intent_hash'];
  const accountId = rowObj['account_id'];
  const nonce = rowObj['nonce'];

  if (typeof intentHash !== 'string' || intentHash.trim().length === 0) {
    return { ok: false, reason: 'Empty intent_hash in simulation output.' };
  }
  if (accountId !== expectedAccountId) {
    return { ok: false, reason: 'intents_executed account_id mismatch.' };
  }
  if (nonce !== expectedNonce) {
    return { ok: false, reason: 'intents_executed nonce mismatch.' };
  }

  const logs = inner['logs'];
  if (!Array.isArray(logs) || logs.length === 0) {
    return { ok: false, reason: 'Missing internal simulation logs.' };
  }

  const dip4ExecutedEvents: Array<Record<string, unknown>> = [];
  for (const line of logs) {
    if (typeof line !== 'string' || !line.startsWith('EVENT_JSON:')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.slice('EVENT_JSON:'.length));
    } catch {
      return { ok: false, reason: 'Malformed EVENT_JSON log line.' };
    }
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, reason: 'Invalid EVENT_JSON object.' };
    }
    const ev = parsed as Record<string, unknown>;
    if (ev['event'] === 'intents_executed') {
      if (ev['standard'] !== 'dip4') {
        return { ok: false, reason: 'Unexpected standard on intents_executed event.' };
      }
      dip4ExecutedEvents.push(ev);
    }
  }

  if (dip4ExecutedEvents.length !== 1) {
    return {
      ok: false,
      reason: `Expected exactly one dip4 intents_executed event, found ${dip4ExecutedEvents.length}.`,
    };
  }

  const matchedEv = dip4ExecutedEvents[0]!;
  const data = matchedEv['data'];
  if (!Array.isArray(data) || data.length !== 1) {
    return { ok: false, reason: 'Expected exactly one entry in dip4 event data.' };
  }
  const dataRow = data[0];
  if (!dataRow || typeof dataRow !== 'object') {
    return { ok: false, reason: 'Malformed dip4 event data row.' };
  }
  const dataObj = dataRow as Record<string, unknown>;
  if (
    dataObj['intent_hash'] !== intentHash ||
    dataObj['account_id'] !== expectedAccountId ||
    dataObj['nonce'] !== expectedNonce
  ) {
    return { ok: false, reason: 'dip4 event data does not match intents_executed.' };
  }

  const version = typeof matchedEv['version'] === 'string' ? matchedEv['version'] : null;
  return {
    ok: true,
    intentHash,
    accountId,
    nonce,
    version,
  };
}

export interface EmptyIntentSimulationSummary {
  readonly verified: true;
  readonly intentHash: string;
  readonly version: string | null;
  readonly saltUsed: string;
  readonly signerIdA: string;
  readonly nonceA: string;
}

export async function simulateEmptyIntentWithKeyA(
  policy: NetworkPolicy,
  initialSaltHex?: string,
  signal?: AbortSignal,
): Promise<EmptyIntentSimulationSummary> {
  // Independent ephemeral key A dedicated solely to public RPC simulate_intents (T27)
  const keyA = await generateEphemeralEd25519Key();

  const attempt = async (saltHex: string): Promise<EmptyIntentSimulationSummary> => {
    const signedA = await signEmptyIntentRawEd25519(keyA, saltHex, Date.now());
    const argsJson = JSON.stringify({
      signed: [
        {
          standard: signedA.standard,
          payload: signedA.payload,
          public_key: signedA.public_key,
          signature: signedA.signature,
        },
      ],
    });
    const res = await policy.requestJson({
      method: 'POST',
      url: `${FASTNEAR_RPC_ORIGIN}/`,
      body: {
        jsonrpc: '2.0',
        id: nextRpcId(),
        method: 'query',
        params: {
          request_type: 'call_function',
          finality: 'final',
          account_id: 'intents.near',
          method_name: 'simulate_intents',
          args_base64: bytesToBase64(new TextEncoder().encode(argsJson)),
        },
      },
      signal,
    });

    const verified = verifySimulationOutput(res.json, signedA.signer_id, signedA.nonce);
    if (!verified.ok) {
      throw new Error(verified.reason);
    }
    return {
      verified: true,
      intentHash: verified.intentHash,
      version: verified.version,
      saltUsed: saltHex,
      signerIdA: signedA.signer_id,
      nonceA: signedA.nonce,
    };
  };

  const firstSalt = initialSaltHex ?? (await fetchIntentsSalt(policy, signal)).currentSalt;
  try {
    return await attempt(firstSalt);
  } catch (err) {
    if (err instanceof PolicyError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : '';
    // Retry at most once ONLY on salt rotation error
    if (/salt|invalid nonce/i.test(msg)) {
      const fresh = await fetchIntentsSalt(policy, signal);
      if (fresh.currentSalt !== firstSalt) {
        return await attempt(fresh.currentSalt);
      }
    }
    throw err;
  }
}
