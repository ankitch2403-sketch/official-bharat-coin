
// Multi-network payment primitives for BHRT.
// All payment amounts use integer base units. Never use floating-point
// arithmetic for transaction amounts.

export const PAYMENT_METHODS = Object.freeze({
  "BSC:USDT": Object.freeze({
    network: "BSC",
    asset: "USDT",
    decimals: 18,
    kind: "token",
    chainId: 56,
  }),
  "BSC:BNB": Object.freeze({
    network: "BSC",
    asset: "BNB",
    decimals: 18,
    kind: "native",
    chainId: 56,
  }),
  "TRON:USDT": Object.freeze({
    network: "TRON",
    asset: "USDT",
    decimals: 6,
    kind: "token",
    chainId: null,
  }),
  "TRON:TRX": Object.freeze({
    network: "TRON",
    asset: "TRX",
    decimals: 6,
    kind: "native",
    chainId: null,
  }),
  "BITCOIN:BTC": Object.freeze({
    network: "BITCOIN",
    asset: "BTC",
    decimals: 8,
    kind: "native",
    chainId: null,
  }),
  "ETHEREUM:ETH": Object.freeze({
    network: "ETHEREUM",
    asset: "ETH",
    decimals: 18,
    kind: "native",
    chainId: 1,
  }),
});

export function getPaymentMethod(network, asset) {
  const key = `${String(network || "").trim().toUpperCase()}:${String(asset || "").trim().toUpperCase()}`;
  const method = PAYMENT_METHODS[key];

  if (!method) {
    throw new Error("Unsupported payment method");
  }

  return method;
}

export function getAllPaymentMethods() {
  return Object.values(PAYMENT_METHODS);
}

// Convert decimal asset amount to integer base units.
// Reject excess decimal precision; never silently round.
export function decimalToRaw(value, decimals) {
  const text = String(value ?? "").trim();

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error("Invalid asset precision");
  }

  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(text)) {
    throw new Error("Invalid decimal amount");
  }

  const [whole, fraction = ""] = text.split(".");

  if (fraction.length > decimals) {
    throw new Error("Amount has too many decimal places");
  }

  const raw =
    BigInt(whole) * (10n ** BigInt(decimals)) +
    BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");

  if (raw <= 0n) {
    throw new Error("Amount must be positive");
  }

  return raw;
}

export function rawToDecimal(rawValue, decimals) {
  const raw = String(rawValue ?? "");

  if (!/^\d+$/.test(raw) || !Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error("Invalid raw amount");
  }

  const n = BigInt(raw);
  const scale = 10n ** BigInt(decimals);
  const whole = (n / scale).toString();
  const fraction = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");

  return fraction ? `${whole}.${fraction}` : whole;
}

export function validateTxHash(network, txHash) {
  const hash = String(txHash || "").trim();

  switch (String(network || "").toUpperCase()) {
    case "BSC":
    case "ETHEREUM":
      return /^0x[0-9a-f]{64}$/i.test(hash);

    case "TRON":
    case "BITCOIN":
      return /^[0-9a-f]{64}$/i.test(hash);

    default:
      return false;
  }
}

// Syntax validation only. Actual network ownership and address validity
// must be checked by the relevant chain verifier.
export function validatePaymentSenderWallet(network, wallet) {
  const value = String(wallet || "").trim();

  switch (String(network || "").toUpperCase()) {
    case "BSC":
    case "ETHEREUM":
      return /^0x[0-9a-f]{40}$/i.test(value);

    case "TRON":
      return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value);

    case "BITCOIN":
      return /^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(value);

    default:
      return false;
  }
}

// BHRT is always delivered on BNB Smart Chain.
export function validateBhrtReceivingWallet(wallet) {
  return /^0x[0-9a-f]{40}$/i.test(String(wallet || "").trim());
}

// Backward-compatible alias for existing imports.
export function validateReceivingWallet(network, wallet) {
  if (String(network || "").toUpperCase() === "BSC") {
    return validateBhrtReceivingWallet(wallet);
  }

  return validatePaymentSenderWallet(network, wallet);
}

// Address comparison matches SQL bhrt_private.addresses_match:
// case-insensitive for EVM hex and Bitcoin bech32 (bc1...),
// case-sensitive for TRON and legacy Base58 Bitcoin addresses.
export function addressesMatch(network, left, right) {
  if (!left || !right) return false;
  const a = String(left).trim();
  const b = String(right).trim();
  const net = String(network || "").toUpperCase();
  if (net === "BSC" || net === "ETHEREUM") {
    return a.toLowerCase() === b.toLowerCase();
  }
  if (net === "BITCOIN" && a.toLowerCase().startsWith("bc1") && b.toLowerCase().startsWith("bc1")) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function classifyRawAmount(actualRaw, expectedRaw) {
  const actual = BigInt(String(actualRaw));
  const expected = BigInt(String(expectedRaw));

  if (actual <= 0n || expected <= 0n) {
    throw new Error("Amounts must be positive integers");
  }

  return actual === expected
    ? "verified"
    : actual < expected
      ? "underpaid"
      : "overpaid";
}

export function assertPaymentMethodMatchesOrder(order, network, asset) {
  const method = getPaymentMethod(network, asset);

  if (
    !order ||
    String(order.payment_network).toUpperCase() !== method.network ||
    String(order.payment_asset).toUpperCase() !== method.asset
  ) {
    throw new Error("Payment method does not match the order");
  }

  return method;
}
