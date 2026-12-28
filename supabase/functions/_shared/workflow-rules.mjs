
import { decimalToRaw, getPaymentMethod } from "./payment-methods.mjs";

export const ALLOWED_BROWSER_ORIGINS = Object.freeze([
  "https://bharatcoin.online",
  "http://localhost:5173",
  "http://127.0.0.1:5500",
]);

export const BHRT_PRICE_PER_1000_USDT = 0.27778;
export const BHRT_PRESALE_CAP_UNITS = 400_000_000n * 10n ** 18n;

const BHRT_PRICE_NUMERATOR = 27_778n;
const USDT_RAW_DENOMINATOR_PER_TOKEN = 100_000_000n;
const SUBTOTAL_THRESHOLD_DENOMINATOR = 10n ** 26n;

export function corsOrigin(origin) {
  return ALLOWED_BROWSER_ORIGINS.includes(origin) ? origin : null;
}

export function parseBhrtQuantityUnits(value) {
  const text = String(value ?? "");

  if (!/^\d+(\.\d{1,18})?$/.test(text)) {
    throw new Error("Invalid BHRT quantity");
  }

  const [whole, fraction = ""] = text.split(".");

  const units =
    BigInt(whole) * 10n ** 18n +
    BigInt((fraction + "0".repeat(18)).slice(0, 18));

  if (units <= 0n || units > BHRT_PRESALE_CAP_UNITS) {
    throw new Error("BHRT quantity is outside the allowed range");
  }

  return units;
}

export function calculateBhrtQuote(quantity) {
  const baseUnits =
    typeof quantity === "bigint"
      ? quantity
      : parseBhrtQuantityUnits(quantity);

  if (baseUnits <= 0n || baseUnits > BHRT_PRESALE_CAP_UNITS) {
    throw new Error("BHRT quantity is outside the allowed range");
  }

  const subtotalNumerator = baseUnits * BHRT_PRICE_NUMERATOR;

  const bonusPercent =
    subtotalNumerator > 100n * SUBTOTAL_THRESHOLD_DENOMINATOR
      ? 10
      : subtotalNumerator > 50n * SUBTOTAL_THRESHOLD_DENOMINATOR
        ? 5
        : 0;

  const bonusUnits =
    (baseUnits * BigInt(bonusPercent) + 50n) / 100n;

  const totalUnits = baseUnits + bonusUnits;

  if (totalUnits > BHRT_PRESALE_CAP_UNITS) {
    throw new Error("Bonus-inclusive BHRT quantity exceeds the presale allocation cap");
  }

  // Exact price: 0.27778 USDT per 1,000 BHRT.
  // Result is denominated in 18-decimal USDT raw units for the BSC USDT base quote.
  const paymentRaw =
    (baseUnits * BHRT_PRICE_NUMERATOR +
      USDT_RAW_DENOMINATOR_PER_TOKEN / 2n) /
    USDT_RAW_DENOMINATOR_PER_TOKEN;

  if (paymentRaw <= 0n) {
    throw new Error("USDT payment amount is below one raw unit");
  }

  return {
    baseUnits,
    subtotalRaw: paymentRaw,
    bonusPercent,
    bonusUnits,
    totalUnits,
    paymentRaw,
  };
}

export function quantityForUsdtAmount(amount) {
  const targetRaw = decimalToRaw(amount, 18);
  const estimate = (targetRaw * USDT_RAW_DENOMINATOR_PER_TOKEN + BHRT_PRICE_NUMERATOR / 2n) / BHRT_PRICE_NUMERATOR;
  for (let distance = 0n; distance <= 10_000n; distance += 1n) {
    for (const candidate of distance === 0n ? [estimate] : [estimate - distance, estimate + distance]) {
      if (candidate <= 0n || candidate > BHRT_PRESALE_CAP_UNITS) continue;
      try {
        const quote = calculateBhrtQuote(candidate);
        if (quote.paymentRaw === targetRaw) {
          const whole = candidate / 10n ** 18n;
          const fraction = (candidate % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
          return { quantity: fraction ? `${whole}.${fraction}` : whole.toString(), quote };
        }
      } catch { /* A candidate near the allocation cap may include an invalid bonus. */ }
    }
  }
  throw new Error("USDT amount cannot be represented at BHRT token precision");
}

export function formatUsdtRaw(value) {
  const raw = String(value ?? "");

  if (!/^\d+$/.test(raw)) {
    throw new Error("USDT raw amount must be a non-negative integer");
  }

  const padded = raw.padStart(19, "0");
  const whole = padded.slice(0, -18).replace(/^0+(?=\d)/, "");
  const fraction = padded.slice(-18).replace(/0+$/, "");

  return fraction ? `${whole}.${fraction}` : whole;
}

export function parseIntegerTokenRaw(value) {
  const text = String(value ?? "");

  if (!/^\d+$/.test(text)) {
    throw new Error("Token raw amount must be an integer");
  }

  const units = BigInt(text);

  if (units <= 0n) {
    throw new Error("Token raw amount must be positive");
  }

  return units;
}

export function classifyAmount(actualRaw, expectedRaw) {
  const actual = BigInt(actualRaw);
  const expected = BigInt(expectedRaw);

  if (actual <= 0n || expected <= 0n) {
    throw new Error("Amounts must be positive");
  }

  return actual === expected
    ? "verified"
    : actual < expected
      ? "underpaid"
      : "overpaid";
}

export function assertOrderCanAcceptPayment(order, now = Date.now()) {
  if (!order || order.status !== "pending_payment") {
    throw new Error("Order is not awaiting payment");
  }

  if (!order.quote_expires_at || Date.parse(order.quote_expires_at) <= now) {
    throw new Error("Order has expired");
  }

  // Confirm that the selected network and asset are one of our six methods.
  getPaymentMethod(order.payment_network, order.payment_asset);

  if (!order.bhrt_receiving_wallet) {
    throw new Error("BHRT receiving wallet is missing");
  }

  return true;
}

export function assertAdmin(userId, adminId) {
  if (!userId || userId !== adminId) {
    throw new Error("Admin access denied");
  }

  return true;
}

export function assertCanAllocate({
  paymentStatus,
  orderStatus,
  existingAllocation,
  actualRaw,
  expectedRaw,
}) {
  if (existingAllocation) {
    throw new Error("An allocation already exists for this order");
  }

  if (paymentStatus !== "verified" || orderStatus !== "verified") {
    throw new Error("Only verified exact payments can be approved");
  }

  if (classifyAmount(actualRaw, expectedRaw) !== "verified") {
    throw new Error("Payment amount does not match");
  }

  return true;
}

export function assertUniqueTransaction(
  network,
  txHash,
  transferIndex,
  existingKeys = new Set(),
) {
  const key =
    `${String(network).toUpperCase()}:` +
    `${String(txHash).toLowerCase()}:` +
    `${Number(transferIndex)}`;

  if (existingKeys.has(key)) {
    throw new Error("This transaction transfer has already been submitted");
  }

  return key;
}
