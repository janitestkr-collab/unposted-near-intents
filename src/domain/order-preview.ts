// Pure local calculation only. Never imports fetch or src/net/*.
import {
  CANONICAL_DECIMALS,
  EIP55_TEST_VECTOR,
  FIXED_LOT_BNB_ATOMIC,
  ceilDiv,
  pow10,
} from './amount.ts';

export interface LimitOrderPreviewAttributes {
  readonly orderType: 'LIMIT';
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly quantity: string;
  readonly side: 'SELL';
  readonly price: string;
  readonly depositType: 'ORIGIN_CHAIN';
  readonly refundTo: string;
  readonly refundType: 'ORIGIN_CHAIN';
  readonly recipient: string;
  readonly recipientType: 'DESTINATION_CHAIN';
  readonly confidentiality: 'basic';
}

export interface LimitOrderSchemaPreview {
  readonly data: {
    readonly type: 'orders';
    readonly attributes: LimitOrderPreviewAttributes;
  };
}

export interface RequiredLimitPreview {
  readonly requiredUsdcAtomic: bigint;
  readonly requiredPrice: string;
  readonly schemaOnly: LimitOrderSchemaPreview;
}

const PRICE_SCALE_DECIMALS = 8;
const PRICE_SCALE_FACTOR = 100_000_000n;

export function formatRequiredLimitPrice(
  requiredUsdcAtomic: bigint,
  quantityBaseAtomic: bigint = FIXED_LOT_BNB_ATOMIC,
  baseDecimals: number = CANONICAL_DECIMALS,
  quoteDecimals: number = CANONICAL_DECIMALS,
): string | null {
  if (requiredUsdcAtomic <= 0n || quantityBaseAtomic <= 0n) {
    return null;
  }

  // ceilDiv(R * 10^baseDecimals * 10^8, quantity * 10^quoteDecimals) / 10^8
  const numerator = requiredUsdcAtomic * pow10(baseDecimals) * PRICE_SCALE_FACTOR;
  const denominator = quantityBaseAtomic * pow10(quoteDecimals);
  const scaled = ceilDiv(numerator, denominator);

  const intPart = (scaled / PRICE_SCALE_FACTOR).toString();
  const fracRaw = (scaled % PRICE_SCALE_FACTOR)
    .toString()
    .padStart(PRICE_SCALE_DECIMALS, '0')
    .replace(/0+$/, '');

  return fracRaw.length > 0 ? `${intPart}.${fracRaw}` : intPart;
}

export function buildLocalLimitOrderPreview(params: {
  requiredUsdcAtomic: bigint;
  baseAssetId: string;
  quoteAssetId: string;
  quantityBaseAtomic?: bigint;
  baseDecimals?: number;
  quoteDecimals?: number;
}): RequiredLimitPreview | null {
  const quantity = params.quantityBaseAtomic ?? FIXED_LOT_BNB_ATOMIC;
  const baseDecimals = params.baseDecimals ?? CANONICAL_DECIMALS;
  const quoteDecimals = params.quoteDecimals ?? CANONICAL_DECIMALS;

  if (params.requiredUsdcAtomic <= 0n) {
    return null;
  }

  const requiredPrice = formatRequiredLimitPrice(
    params.requiredUsdcAtomic,
    quantity,
    baseDecimals,
    quoteDecimals,
  );
  if (!requiredPrice) return null;

  const attributes: LimitOrderPreviewAttributes = {
    orderType: 'LIMIT',
    baseAsset: params.baseAssetId,
    quoteAsset: params.quoteAssetId,
    quantity: quantity.toString(),
    side: 'SELL',
    price: requiredPrice,
    depositType: 'ORIGIN_CHAIN',
    refundTo: EIP55_TEST_VECTOR,
    refundType: 'ORIGIN_CHAIN',
    recipient: EIP55_TEST_VECTOR,
    recipientType: 'DESTINATION_CHAIN',
    confidentiality: 'basic',
  };

  return {
    requiredUsdcAtomic: params.requiredUsdcAtomic,
    requiredPrice,
    schemaOnly: {
      data: {
        type: 'orders',
        attributes,
      },
    },
  };
}
