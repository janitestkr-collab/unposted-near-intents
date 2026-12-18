import { keccak_256 } from '@noble/hashes/sha3';
import { NetworkPolicy, ONE_CLICK_ORIGIN, PolicyError } from './policy.ts';
import {
  assertEmptyIntentsPayload,
  base58Encode,
  buildEmptyIntentPayload,
  buildVersionedNonce,
  bytesToHexLower,
  generateEphemeralEd25519Key,
  hexToBytes,
  signEmptyIntentRawEd25519,
} from './rpc.ts';
import { validatePrivateBalances } from './validate.ts';

// secp256k1 curve constants for pure-TS ERC-191 signer recovery (zero extra deps)
const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

interface CurvePoint {
  readonly x: bigint;
  readonly y: bigint;
}

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % m;
    }
    e >>= 1n;
    b = (b * b) % m;
  }
  return result;
}

function modInv(a: bigint, m: bigint): bigint {
  const v = mod(a, m);
  if (v === 0n) throw new Error('Division by zero in modular inverse');
  return modPow(v, m - 2n, m);
}

function pointAdd(p1: CurvePoint | null, p2: CurvePoint | null): CurvePoint | null {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x) {
    if (mod(p1.y + p2.y, SECP_P) === 0n) return null;
    const lam = mod(3n * p1.x * p1.x * modInv(2n * p1.y, SECP_P), SECP_P);
    const x3 = mod(lam * lam - 2n * p1.x, SECP_P);
    const y3 = mod(lam * (p1.x - x3) - p1.y, SECP_P);
    return { x: x3, y: y3 };
  }
  const lam = mod((p2.y - p1.y) * modInv(p2.x - p1.x, SECP_P), SECP_P);
  const x3 = mod(lam * lam - p1.x - p2.x, SECP_P);
  const y3 = mod(lam * (p1.x - x3) - p1.y, SECP_P);
  return { x: x3, y: y3 };
}

function pointMul(k: bigint, pt: CurvePoint): CurvePoint | null {
  let scalar = mod(k, SECP_N);
  let acc: CurvePoint | null = null;
  let addend: CurvePoint | null = pt;
  while (scalar > 0n) {
    if ((scalar & 1n) === 1n) {
      acc = pointAdd(acc, addend);
    }
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return acc;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = 0; i < bytes.length; i += 1) {
    n = (n << 8n) | BigInt(bytes[i] ?? 0);
  }
  return n;
}

function bigIntTo32Bytes(n: bigint): Uint8Array {
  const hex = n.toString(16).padStart(64, '0');
  return hexToBytes(hex);
}

export type Erc191NormalizationResult =
  | { readonly ok: true; readonly recoveryId: 0 | 1; readonly bytes65: Uint8Array; readonly signature: string }
  | { readonly ok: false; readonly reason: string };

export function normalizeErc191Signature(hexSig: string): Erc191NormalizationResult {
  if (typeof hexSig !== 'string') {
    return { ok: false, reason: 'Signature must be a hex string.' };
  }
  const clean = hexSig.startsWith('0x') || hexSig.startsWith('0X') ? hexSig.slice(2) : hexSig;
  if (clean.length !== 130 || !/^[0-9a-fA-F]{130}$/.test(clean)) {
    return { ok: false, reason: 'ERC-191 signature must be 65 bytes (130 hex chars).' };
  }
  const raw = hexToBytes(clean);
  const rawV = raw[64];
  let recoveryId: 0 | 1;
  if (rawV === 27 || rawV === 0) {
    recoveryId = 0;
  } else if (rawV === 28 || rawV === 1) {
    recoveryId = 1;
  } else {
    return { ok: false, reason: `Unsupported ERC-191 v value: ${String(rawV)}.` };
  }

  const normalized = new Uint8Array(65);
  normalized.set(raw.subarray(0, 64), 0);
  normalized[64] = recoveryId;

  return {
    ok: true,
    recoveryId,
    bytes65: normalized,
    signature: `secp256k1:${base58Encode(normalized)}`,
  };
}

export function hashErc191Message(payloadUtf8: string): Uint8Array {
  const payloadBytes = new TextEncoder().encode(payloadUtf8);
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${payloadBytes.byteLength}`);
  const combined = new Uint8Array(prefix.byteLength + payloadBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(payloadBytes, prefix.byteLength);
  return keccak_256(combined);
}

export function recoverErc191Address(payloadUtf8: string, bytes65: Uint8Array): string | null {
  try {
    if (bytes65.byteLength !== 65) return null;
    const r = bytesToBigInt(bytes65.subarray(0, 32));
    const s = bytesToBigInt(bytes65.subarray(32, 64));
    const v = bytes65[64];
    if (r <= 0n || r >= SECP_N || s <= 0n || s >= SECP_N) return null;
    if (v !== 0 && v !== 1) return null;

    const x = r;
    const ySquared = mod(modPow(x, 3n, SECP_P) + 7n, SECP_P);
    let y = modPow(ySquared, (SECP_P + 1n) / 4n, SECP_P);
    if (mod(y * y, SECP_P) !== ySquared) return null;
    if ((y & 1n) !== BigInt(v)) {
      y = SECP_P - y;
    }

    const R: CurvePoint = { x, y };
    const z = bytesToBigInt(hashErc191Message(payloadUtf8));
    const rInv = modInv(r, SECP_N);
    const u1 = mod(SECP_N - mod(z * rInv, SECP_N), SECP_N);
    const u2 = mod(s * rInv, SECP_N);

    const gPart = pointMul(u1, { x: SECP_GX, y: SECP_GY });
    const rPart = pointMul(u2, R);
    const Q = pointAdd(gPart, rPart);
    if (!Q) return null;

    const pub64 = new Uint8Array(64);
    pub64.set(bigIntTo32Bytes(Q.x), 0);
    pub64.set(bigIntTo32Bytes(Q.y), 32);
    const addrHash = keccak_256(pub64);
    return `0x${bytesToHexLower(addrHash.subarray(12, 32))}`;
  } catch {
    return null;
  }
}

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface SignedDataPayload {
  readonly standard: 'raw_ed25519' | 'erc191';
  readonly payload: string;
  readonly public_key?: string;
  readonly signature: string;
}

export async function signEmptyIntentWithErc191Wallet(params: {
  provider: Eip1193Provider;
  saltHex: string;
  startMs?: number;
}): Promise<{ signedData: SignedDataPayload; signerId: string; nonce: string }> {
  const accountsRaw = await params.provider.request({ method: 'eth_requestAccounts' });
  if (!Array.isArray(accountsRaw) || typeof accountsRaw[0] !== 'string') {
    throw new Error('Wallet connection rejected or returned no account.');
  }
  const address = accountsRaw[0].toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) {
    throw new Error('Wallet returned an invalid EVM address.');
  }

  const { nonceBase64, deadlineIso } = buildVersionedNonce(params.saltHex, params.startMs ?? Date.now());
  const payload = buildEmptyIntentPayload(address, deadlineIso, nonceBase64);
  assertEmptyIntentsPayload(payload);

  const payloadHex = `0x${bytesToHexLower(new TextEncoder().encode(payload))}`;
  const sigRaw = await params.provider.request({
    method: 'personal_sign',
    params: [payloadHex, address],
  });
  if (typeof sigRaw !== 'string') {
    throw new Error('Wallet signature rejected.');
  }

  const normalized = normalizeErc191Signature(sigRaw);
  if (!normalized.ok) {
    throw new Error(normalized.reason);
  }

  const recovered = recoverErc191Address(payload, normalized.bytes65);
  if (!recovered || recovered !== address) {
    throw new Error('Recovered ERC-191 signer address does not match selected account.');
  }

  return {
    signedData: {
      standard: 'erc191',
      payload,
      signature: normalized.signature,
    },
    signerId: address,
    nonce: nonceBase64,
  };
}

export interface AuthResponseValidated {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSec: number;
  readonly refreshExpiresInSec: number;
}

export function validateAuthenticateResponse(raw: unknown): AuthResponseValidated | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const accessToken = obj['accessToken'];
  const refreshToken = obj['refreshToken'];
  const expiresIn = obj['expiresIn'];
  const refreshExpiresIn = obj['refreshExpiresIn'];

  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) return null;
  if (typeof refreshToken !== 'string' || refreshToken.trim().length === 0) return null;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  if (
    typeof refreshExpiresIn !== 'number' ||
    !Number.isFinite(refreshExpiresIn) ||
    refreshExpiresIn <= 0
  ) {
    return null;
  }

  return {
    accessToken,
    refreshToken,
    expiresInSec: expiresIn,
    refreshExpiresInSec: refreshExpiresIn,
  };
}

export interface RefreshResponseValidated {
  readonly accessToken: string;
  readonly expiresInSec: number;
}

export function validateRefreshResponse(raw: unknown): RefreshResponseValidated | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const accessToken = obj['accessToken'];
  const expiresIn = obj['expiresIn'];
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) return null;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  return { accessToken, expiresInSec: expiresIn };
}

export type SessionMode = 'ephemeral' | 'wallet';

export interface PrivateBalanceSnapshot {
  readonly availableAtomic: bigint;
  readonly observedAtMs: number;
  readonly refreshedBeforeRead: boolean;
  readonly sessionExpiresAtMs: number;
  readonly mode: SessionMode;
  readonly entryCount: number;
}

export class SessionError extends Error {
  readonly code:
    | 'not_authenticated'
    | 'refresh_expired'
    | 'auth_schema_invalid'
    | 'refresh_failed'
    | 'balance_schema_invalid'
    | 'session_wiped';

  constructor(code: SessionError['code'], message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

export class PrivateSessionManager {
  private generation = 0;
  private mode: SessionMode | null = null;
  private signerIdB: string | null = null;
  private lastNonceB: string | null = null;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private accessExpiresAtMs = 0;
  private refreshExpiresAtMs = 0;
  private hasRefreshedOnce = false;
  private inFlightRefresh: Promise<string> | null = null;

  getGeneration(): number {
    return this.generation;
  }

  isAuthenticated(): boolean {
    return this.accessToken !== null && this.refreshToken !== null;
  }

  getMode(): SessionMode | null {
    return this.mode;
  }

  getSignerIdForAuditOnly(): string | null {
    return this.signerIdB;
  }

  getLastNonceForAuditOnly(): string | null {
    return this.lastNonceB;
  }

  getSessionExpiresAtMs(): number {
    return Math.min(this.accessExpiresAtMs, this.refreshExpiresAtMs);
  }

  wipe(): void {
    this.generation += 1;
    this.mode = null;
    this.signerIdB = null;
    this.lastNonceB = null;
    this.accessToken = null;
    this.refreshToken = null;
    this.accessExpiresAtMs = 0;
    this.refreshExpiresAtMs = 0;
    this.hasRefreshedOnce = false;
    this.inFlightRefresh = null;
  }

  async authenticateEphemeral(
    policy: NetworkPolicy,
    saltHex: string,
    signal?: AbortSignal,
    nowMs: () => number = () => Date.now(),
  ): Promise<{ mode: 'ephemeral'; signerIdB: string; nonceB: string }> {
    const startGen = this.generation;
    // Independent ephemeral key B dedicated solely to 1Click auth (T27)
    const keyB = await generateEphemeralEd25519Key();
    const signedB = await signEmptyIntentRawEd25519(keyB, saltHex, nowMs());

    const signedData: SignedDataPayload = {
      standard: 'raw_ed25519',
      payload: signedB.payload,
      public_key: signedB.public_key,
      signature: signedB.signature,
    };

    await this.authenticateWithSignedData(
      policy,
      signedData,
      'ephemeral',
      signedB.signer_id,
      signedB.nonce,
      startGen,
      signal,
      nowMs,
    );

    return { mode: 'ephemeral', signerIdB: signedB.signer_id, nonceB: signedB.nonce };
  }

  async authenticateWallet(
    policy: NetworkPolicy,
    provider: Eip1193Provider,
    saltHex: string,
    signal?: AbortSignal,
    nowMs: () => number = () => Date.now(),
  ): Promise<{ mode: 'wallet'; signerIdB: string; nonceB: string }> {
    const startGen = this.generation;
    const { signedData, signerId, nonce } = await signEmptyIntentWithErc191Wallet({
      provider,
      saltHex,
      startMs: nowMs(),
    });

    await this.authenticateWithSignedData(
      policy,
      signedData,
      'wallet',
      signerId,
      nonce,
      startGen,
      signal,
      nowMs,
    );

    return { mode: 'wallet', signerIdB: signerId, nonceB: nonce };
  }

  private async authenticateWithSignedData(
    policy: NetworkPolicy,
    signedData: SignedDataPayload,
    mode: SessionMode,
    signerId: string,
    nonce: string,
    expectedGen: number,
    signal?: AbortSignal,
    nowMs: () => number = () => Date.now(),
  ): Promise<void> {
    const res = await policy.requestJson({
      method: 'POST',
      url: `${ONE_CLICK_ORIGIN}/v0/auth/authenticate`,
      body: { signedData },
      signal,
    });

    // Discard late response if logout/wipe occurred in flight (T38)
    if (this.generation !== expectedGen) {
      throw new SessionError('session_wiped', 'Session ended before authentication completed.');
    }

    if (res.status !== 200 && res.status !== 201) {
      throw new PolicyError('http_error', `Unexpected HTTP ${res.status} from /v0/auth/authenticate.`, {
        httpStatus: res.status,
      });
    }

    const validated = validateAuthenticateResponse(res.json);
    if (!validated) {
      throw new SessionError('auth_schema_invalid', 'Authentication response failed schema validation.');
    }

    const t = nowMs();
    this.mode = mode;
    this.signerIdB = signerId;
    this.lastNonceB = nonce;
    this.accessToken = validated.accessToken;
    this.refreshToken = validated.refreshToken;
    this.accessExpiresAtMs = t + validated.expiresInSec * 1000;
    this.refreshExpiresAtMs = t + validated.refreshExpiresInSec * 1000;
    this.hasRefreshedOnce = false;
    this.inFlightRefresh = null;
  }

  async refreshAccessToken(
    policy: NetworkPolicy,
    signal?: AbortSignal,
    nowMs: () => number = () => Date.now(),
  ): Promise<string> {
    if (!this.refreshToken) {
      throw new SessionError('not_authenticated', 'No active session to refresh.');
    }
    if (nowMs() >= this.refreshExpiresAtMs) {
      this.wipe();
      throw new SessionError('refresh_expired', 'Session expired. Re-authenticate to read balance.');
    }

    // Single-flight deduplication prevents parallel duplicate refresh calls (T36)
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const expectedGen = this.generation;
    const tokenToUse = this.refreshToken;

    const promise = (async (): Promise<string> => {
      try {
        const res = await policy.requestJson({
          method: 'POST',
          url: `${ONE_CLICK_ORIGIN}/v0/auth/refresh`,
          body: { refreshToken: tokenToUse },
          signal,
        });

        if (this.generation !== expectedGen) {
          throw new SessionError('session_wiped', 'Session ended during token refresh.');
        }
        if (res.status !== 200 && res.status !== 201) {
          throw new PolicyError('http_error', `Unexpected HTTP ${res.status} from /v0/auth/refresh.`, {
            httpStatus: res.status,
          });
        }
        const validated = validateRefreshResponse(res.json);
        if (!validated) {
          throw new SessionError('refresh_failed', 'Refresh response failed schema validation.');
        }

        // Immediately overwrite old accessToken reference
        this.accessToken = validated.accessToken;
        this.accessExpiresAtMs = nowMs() + validated.expiresInSec * 1000;
        this.hasRefreshedOnce = true;
        return validated.accessToken;
      } catch (err) {
        if (err instanceof PolicyError && err.kind === 'unauthorized_401') {
          this.wipe();
          throw new SessionError('refresh_expired', 'Refresh rejected. Re-authenticate to continue.');
        }
        throw err;
      } finally {
        if (this.generation === expectedGen) {
          this.inFlightRefresh = null;
        }
      }
    })();

    this.inFlightRefresh = promise;
    return promise;
  }

  async fetchPrivateBalance(
    policy: NetworkPolicy,
    targetTokenId: string,
    signal?: AbortSignal,
    nowMs: () => number = () => Date.now(),
  ): Promise<PrivateBalanceSnapshot> {
    if (!this.isAuthenticated() || !this.mode) {
      throw new SessionError('not_authenticated', 'Authenticate before reading private balance.');
    }

    const expectedGen = this.generation;
    let refreshedBeforeRead = false;

    // Spec §3.2 #7: First read always executes one real refresh and drops initial accessToken
    if (!this.hasRefreshedOnce || nowMs() >= this.accessExpiresAtMs) {
      await this.refreshAccessToken(policy, signal, nowMs);
      refreshedBeforeRead = true;
    }

    if (this.generation !== expectedGen || !this.accessToken || !this.mode) {
      throw new SessionError('session_wiped', 'Session ended before reading balance.');
    }

    const readOnce = async (bearer: string) =>
      policy.requestJson({
        method: 'GET',
        url: `${ONE_CLICK_ORIGIN}/v0/account/balances`,
        headers: { Authorization: `Bearer ${bearer}` },
        signal,
      });

    let res;
    try {
      res = await readOnce(this.accessToken);
    } catch (err) {
      // On 401, retry refresh AT MOST ONCE if refreshToken is still valid; otherwise wipe (T36, T37)
      if (err instanceof PolicyError && err.kind === 'unauthorized_401') {
        if (this.generation !== expectedGen) {
          throw new SessionError('session_wiped', 'Session ended during balance check.');
        }
        const newAccess = await this.refreshAccessToken(policy, signal, nowMs);
        refreshedBeforeRead = true;
        try {
          res = await readOnce(newAccess);
        } catch (retryErr) {
          if (retryErr instanceof PolicyError && retryErr.kind === 'unauthorized_401') {
            this.wipe();
            throw new SessionError('refresh_expired', 'Session unauthorized after refresh. Re-authenticate.');
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }

    if (this.generation !== expectedGen || !this.mode) {
      throw new SessionError('session_wiped', 'Session ended while balance response was in flight.');
    }

    if (res.status !== 200) {
      throw new PolicyError('http_error', `Unexpected HTTP ${res.status} from /v0/account/balances.`, {
        httpStatus: res.status,
      });
    }

    const parsed = validatePrivateBalances(res.json, targetTokenId);
    if (!parsed.ok) {
      throw new SessionError('balance_schema_invalid', parsed.reason);
    }

    return {
      availableAtomic: parsed.availableAtomic,
      observedAtMs: res.receivedAtMs,
      refreshedBeforeRead,
      sessionExpiresAtMs: this.getSessionExpiresAtMs(),
      mode: this.mode,
      entryCount: parsed.entryCount,
    };
  }
}
