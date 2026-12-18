export const CANONICAL_DECIMALS = 18;
export const MAX_TARGET_INT_DIGITS = 12;
export const MAX_TARGET_DECIMALS = 2;
export const FIXED_LOT_BNB_STR = '0.1';
export const FIXED_LOT_BNB_ATOMIC = 100_000_000_000_000_000n;
export const SLIPPAGE_TOLERANCE_BPS = 50;

// Public EIP-55 test vector used strictly for dry quotes; never presented as a deposit address.
export const EIP55_TEST_VECTOR = '0x52908400098527886E0F7030069857D2E4169EE7';

export type TargetParseErrorCode =
  | 'empty'
  | 'invalid_format'
  | 'too_many_decimals'
  | 'integer_too_long'
  | 'non_positive';

export type ParseTargetResult =
  | { ok: true; atomic: bigint; canonicalInput: string }
  | { ok: false; code: TargetParseErrorCode; message: string };

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const ATOMIC_UINT_RE = /^\d+$/;

export function pow10(exp: number): bigint {
  if (!Number.isInteger(exp) || exp < 0) {
    throw new RangeError('Exponent must be a non-negative integer');
  }
  return 10n ** BigInt(exp);
}

export function centUnit(decimals: number = CANONICAL_DECIMALS): bigint {
  if (!Number.isInteger(decimals) || decimals < 2) {
    throw new RangeError('Decimals must be an integer >= 2');
  }
  return pow10(decimals - 2);
}

export function maxTargetAtomic(decimals: number = CANONICAL_DECIMALS): bigint {
  // 999,999,999,999.99 USDC
  return 999_999_999_999_99n * centUnit(decimals);
}

export function parseAtomicUint(raw: unknown): bigint | null {
  if (typeof raw !== 'string') return null;
  if (!ATOMIC_UINT_RE.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

export function parseDecimalToAtomic(raw: string, decimals: number): bigint | null {
  if (typeof raw !== 'string') return null;
  const match = DECIMAL_RE.exec(raw);
  if (!match) return null;
  const intPart = match[1] ?? '';
  const fracPart = match[2] ?? '';
  if (fracPart.length > decimals) return null;
  const padded = fracPart.padEnd(decimals, '0');
  return BigInt(intPart + padded);
}

export function parseTargetUsdc(
  raw: string,
  decimals: number = CANONICAL_DECIMALS,
): ParseTargetResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return {
      ok: false,
      code: 'empty',
      message: 'Enter a positive USDC target to check coverage.',
    };
  }

  // Reject any whitespace, currency symbols, commas, signs, exponents, or non-ASCII chars.
  const match = DECIMAL_RE.exec(raw);
  if (!match) {
    return {
      ok: false,
      code: 'invalid_format',
      message: 'Use digits only with up to two decimals (no commas, spaces, or signs).',
    };
  }

  const intPart = match[1] ?? '';
  const fracPart = match[2] ?? '';

  if (fracPart.length > MAX_TARGET_DECIMALS) {
    return {
      ok: false,
      code: 'too_many_decimals',
      message: 'Target accepts at most two decimal places (0.01 USDC steps).',
    };
  }

  if (intPart.length > MAX_TARGET_INT_DIGITS) {
    return {
      ok: false,
      code: 'integer_too_long',
      message: 'Target integer part cannot exceed 12 digits.',
    };
  }

  const atomic = BigInt(intPart + fracPart.padEnd(decimals, '0'));
  if (atomic <= 0n) {
    return {
      ok: false,
      code: 'non_positive',
      message: 'Target must be greater than zero.',
    };
  }

  const normalizedInt = BigInt(intPart).toString();
  const canonicalInput = fracPart.length > 0 ? `${normalizedInt}.${fracPart}` : normalizedInt;
  return { ok: true, atomic, canonicalInput };
}

export function floorToCent(atomic: bigint, decimals: number = CANONICAL_DECIMALS): bigint {
  const u = centUnit(decimals);
  return (atomic / u) * u;
}

export function ceilToCent(atomic: bigint, decimals: number = CANONICAL_DECIMALS): bigint {
  if (atomic <= 0n) return 0n;
  const u = centUnit(decimals);
  return ((atomic + u - 1n) / u) * u;
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError('Denominator must be positive');
  }
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

export function addThousandsSeparators(intStr: string): string {
  const negative = intStr.startsWith('-');
  const digits = negative ? intStr.slice(1) : intStr;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
}

export function formatAtomicExact(
  atomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
  options?: { trimTrailingZeros?: boolean; minDecimals?: number; groupThousands?: boolean },
): string {
  const trimTrailingZeros = options?.trimTrailingZeros ?? true;
  const minDecimals = options?.minDecimals ?? 0;
  const groupThousands = options?.groupThousands ?? false;

  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const scale = pow10(decimals);
  const intPart = (abs / scale).toString();
  const rawFrac = (abs % scale).toString().padStart(decimals, '0');

  let frac = rawFrac;
  if (trimTrailingZeros) {
    frac = frac.replace(/0+$/, '');
    if (frac.length < minDecimals) {
      frac = frac.padEnd(minDecimals, '0');
    }
  } else if (frac.length < minDecimals) {
    frac = frac.padEnd(minDecimals, '0');
  }

  const formattedInt = groupThousands ? addThousandsSeparators(intPart) : intPart;
  const sign = negative ? '-' : '';
  return frac.length > 0 ? `${sign}${formattedInt}.${frac}` : `${sign}${formattedInt}`;
}

export function formatCentEditable(
  atomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
): string {
  const u = centUnit(decimals);
  const cents = atomic / u;
  const whole = cents / 100n;
  const rem = cents % 100n;
  return `${whole.toString()}.${rem.toString().padStart(2, '0')}`;
}

export function formatCompactFigure(
  atomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
  options?: { groupThousands?: boolean; maxDecimals?: number },
): string {
  const groupThousands = options?.groupThousands ?? true;
  const maxDecimals = options?.maxDecimals ?? 6;
  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const scale = pow10(decimals);
  const intPart = (abs / scale).toString();
  const rawFrac = (abs % scale).toString().padStart(decimals, '0');
  const sliced = rawFrac.slice(0, Math.min(maxDecimals, decimals)).replace(/0+$/, '');
  const formattedInt = groupThousands ? addThousandsSeparators(intPart) : intPart;
  const sign = negative ? '-' : '';
  return sliced.length > 0 ? `${sign}${formattedInt}.${sliced}` : `${sign}${formattedInt}`;
}

export interface DiffDisplay {
  display: string;
  exact: string;
  isSubCent: boolean;
}

export function formatDiffDisplay(
  diffMagnitudeAtomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
  kind: 'shortfall' | 'spare',
): DiffDisplay {
  const exact = `${formatAtomicExact(diffMagnitudeAtomic, decimals, {
    trimTrailingZeros: true,
    groupThousands: true,
  })} USDC`;

  if (diffMagnitudeAtomic === 0n) {
    return { display: '0 USDC', exact: '0 USDC', isSubCent: false };
  }

  const u = centUnit(decimals);
  if (diffMagnitudeAtomic < u) {
    return { display: '<0.01 USDC', exact, isSubCent: true };
  }

  const rounded = kind === 'shortfall'
    ? ceilToCent(diffMagnitudeAtomic, decimals)
    : floorToCent(diffMagnitudeAtomic, decimals);

  const formatted = formatAtomicExact(rounded, decimals, {
    trimTrailingZeros: false,
    groupThousands: true,
  });
  const [intPart = '0', fracPart = '00'] = formatted.split('.');
  return {
    display: `${intPart}.${fracPart.slice(0, 2)} USDC`,
    exact,
    isSubCent: false,
  };
}

export function atomicToRatio(value: bigint, axisMax: bigint): number {
  if (axisMax <= 0n || value <= 0n) return 0;
  // Scale to 10^9 precision in bigint before converting to IEEE-754 number
  const scaled = (value * 1_000_000_000n) / axisMax;
  if (scaled > 1_000_000_000n) return Number(scaled) / 1_000_000_000;
  return Number(scaled) / 1_000_000_000;
}

export function computeNiceAxisMax(
  maxObservedAtomic: bigint,
  decimals: number = CANONICAL_DECIMALS,
): bigint {
  const oneUsdc = pow10(decimals);
  const floorVal = maxObservedAtomic > oneUsdc ? maxObservedAtomic : oneUsdc;
  // 115% headroom, rounded up to a clean integer USDC multiple
  const paddedAtomic = ceilDiv(floorVal * 115n, 100n);
  const paddedWhole = ceilDiv(paddedAtomic, oneUsdc);

  // Determine magnitude 10^k in whole USDC
  const digits = paddedWhole.toString().length;
  const mag = pow10(Math.max(0, digits - 1));
  const candidates = [1n, 2n, 25n, 5n, 10n];

  let niceWhole = mag * 10n;
  for (const mult of candidates) {
    const candidate = mult === 25n ? (mag * 25n) / 10n : mag * mult;
    if (candidate >= paddedWhole && candidate > 0n) {
      if (candidate < niceWhole) {
        niceWhole = candidate;
      }
    }
  }

  // Special case when paddedWhole is small (e.g., 2 -> 2, 3 -> 5, 4 -> 5, 50 -> 50)
  if (paddedWhole <= 10n) {
    for (const small of [2n, 5n, 10n]) {
      if (small >= paddedWhole) {
        niceWhole = small;
        break;
      }
    }
  }

  return niceWhole * oneUsdc;
}
