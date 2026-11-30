type RateBase = "TOTAL" | "SUBTOTAL";
type PricingMode = "PERCENT" | "FIXED";

// PAY0's financial posting derives subtotal from total using this IVA factor.
const TOTAL_PER_100_SUBTOTAL = 116;
const RATE_PRECISION = 10_000;

export function equivalentRate(
  rate: number,
  pricingMode: PricingMode,
  from: RateBase,
  to: RateBase,
): number {
  if (pricingMode === "FIXED" || from === to) return rate;
  return to === "SUBTOTAL" ? rate * TOTAL_PER_100_SUBTOTAL / 100 : rate * 100 / TOTAL_PER_100_SUBTOTAL;
}

export function minimumRateForBase(
  rate: number,
  pricingMode: PricingMode,
  from: RateBase,
  to: RateBase,
): number {
  if (pricingMode === "FIXED") return rate;
  const scaled = equivalentRate(rate, pricingMode, from, to) * RATE_PRECISION;
  // Round up to the first price PAY0 can store that covers the inherited rate.
  const floatingPointTolerance = Number.EPSILON * Math.abs(scaled);
  return Math.ceil(scaled - floatingPointTolerance) / RATE_PRECISION;
}
