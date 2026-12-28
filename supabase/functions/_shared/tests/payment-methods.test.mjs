import test from "node:test";
import assert from "node:assert/strict";
import {
  getPaymentMethod, decimalToRaw, rawToDecimal, validateTxHash,
  validatePaymentSenderWallet, validateBhrtReceivingWallet,
  validateReceivingWallet, classifyRawAmount,
} from "../payment-methods.mjs";
import { calculateBhrtQuote, formatUsdtRaw, assertUniqueTransaction, quantityForUsdtAmount } from "../workflow-rules.mjs";

test("all six intended payment methods are defined with correct base precision", () => {
  assert.equal(getPaymentMethod("BSC", "USDT").decimals, 18);
  assert.equal(getPaymentMethod("BSC", "BNB").decimals, 18);
  assert.equal(getPaymentMethod("TRON", "USDT").decimals, 6);
  assert.equal(getPaymentMethod("TRON", "TRX").decimals, 6);
  assert.equal(getPaymentMethod("BITCOIN", "BTC").decimals, 8);
  assert.equal(getPaymentMethod("ETHEREUM", "ETH").decimals, 18);
});

test("decimal conversion is exact and rejects excess precision", () => {
  assert.equal(decimalToRaw("1.000001", 6), 1000001n);
  assert.equal(decimalToRaw("0.00000001", 8), 1n);
  assert.equal(rawToDecimal("1000001", 6), "1.000001");
  assert.throws(() => decimalToRaw("1.0000001", 6), /too many decimal/);
  assert.throws(() => decimalToRaw("0", 6), /positive/);
});

test("transaction hash formats are network-specific", () => {
  assert.equal(validateTxHash("BSC", "0x" + "a".repeat(64)), true);
  assert.equal(validateTxHash("ETHEREUM", "0x" + "a".repeat(64)), true);
  assert.equal(validateTxHash("TRON", "a".repeat(64)), true);
  assert.equal(validateTxHash("BITCOIN", "a".repeat(64)), true);
  assert.equal(validateTxHash("TRON", "0x" + "a".repeat(64)), false);
});

test("receiving wallet syntax accepts the saved address formats", () => {
  assert.equal(validateReceivingWallet("BSC", "0xA840bcA1db5338e4570B31353A1B0f2bD221531A"), true);
  assert.equal(validateReceivingWallet("ETHEREUM", "0xA840bcA1db5338e4570B31353A1B0f2bD221531A"), true);
  assert.equal(validateReceivingWallet("TRON", "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW"), true);
  assert.equal(validateReceivingWallet("BITCOIN", "bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt"), true);
});

test("amount classification is exact", () => {
  assert.equal(classifyRawAmount("100", "100"), "verified");
  assert.equal(classifyRawAmount("99", "100"), "underpaid");
  assert.equal(classifyRawAmount("101", "100"), "overpaid");
});

test("the six methods keep their network, asset, kind and precision mapping", () => {
  assert.deepEqual(
    [
      ["BSC", "USDT", "token", 18], ["BSC", "BNB", "native", 18],
      ["TRON", "USDT", "token", 6], ["TRON", "TRX", "native", 6],
      ["ETHEREUM", "ETH", "native", 18], ["BITCOIN", "BTC", "native", 8],
    ].map(([network, asset]) => {
      const { kind, decimals } = getPaymentMethod(network, asset);
      return [network, asset, kind, decimals];
    }),
    [
      ["BSC", "USDT", "token", 18], ["BSC", "BNB", "native", 18],
      ["TRON", "USDT", "token", 6], ["TRON", "TRX", "native", 6],
      ["ETHEREUM", "ETH", "native", 18], ["BITCOIN", "BTC", "native", 8],
    ],
  );
  assert.throws(() => getPaymentMethod("ETHEREUM", "USDT"), /Unsupported/);
});

test("price and bonus rules use strict 50 and 100 USDT thresholds", () => {
  const denominator = 10n ** 26n;
  const priceNumerator = 27_778n;
  const quantityUnitsAt = (usdt) => (BigInt(usdt) * denominator) / priceNumerator;
  const q50 = quantityUnitsAt(50);
  const q100 = quantityUnitsAt(100);
  assert.equal(calculateBhrtQuote(q50).bonusPercent, 0);
  assert.equal(calculateBhrtQuote(q50 + 1n).bonusPercent, 5);
  assert.equal(calculateBhrtQuote(q100).bonusPercent, 5);
  assert.equal(calculateBhrtQuote(q100 + 1n).bonusPercent, 10);
  assert.equal(calculateBhrtQuote("100000").bonusPercent, 0);
  assert.equal(calculateBhrtQuote("200000").bonusPercent, 5);
  assert.equal(calculateBhrtQuote("400000").bonusPercent, 10);
});

test("USDT budget input resolves to an exact BHRT base quantity and preserves the requested raw amount", () => {
  for (const amount of ["1", "50", "55.556", "100", "111.112", "250.123456789012345678"]) {
    const result = quantityForUsdtAmount(amount);
    assert.equal(result.quote.paymentRaw, decimalToRaw(amount, 18));
    assert.equal(calculateBhrtQuote(result.quantity).totalUnits, result.quote.totalUnits);
  }
  assert.throws(() => quantityForUsdtAmount("0"), /positive/);
  assert.throws(() => quantityForUsdtAmount("1.0000000000000000001"), /too many/);
});

test("raw conversions round trip at each payment asset precision", () => {
  for (const decimals of [6, 8, 18]) {
    const value = `123.${"0".repeat(decimals - 1)}1`;
    const raw = decimalToRaw(value, decimals);
    assert.equal(decimalToRaw(rawToDecimal(raw, decimals), decimals), raw);
    assert.throws(() => decimalToRaw(`1.${"1".repeat(decimals + 1)}`, decimals), /too many/);
  }
  assert.throws(() => decimalToRaw("1e3", 18), /Invalid decimal/);
  assert.throws(() => decimalToRaw("-1", 18), /Invalid decimal/);
  assert.equal(formatUsdtRaw("1000000000000000000"), "1");
});

test("sender and BHRT destination wallet validation stay separate", () => {
  const evmWallet = "0x" + "a".repeat(40);
  const tronWallet = "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW";
  const bitcoinWallet = "bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt";
  assert.equal(validatePaymentSenderWallet("BSC", evmWallet), true);
  assert.equal(validatePaymentSenderWallet("TRON", tronWallet), true);
  assert.equal(validatePaymentSenderWallet("BITCOIN", bitcoinWallet), true);
  assert.equal(validateBhrtReceivingWallet(evmWallet), true);
  assert.equal(validateBhrtReceivingWallet(tronWallet), false);
  assert.equal(validatePaymentSenderWallet("TRON", evmWallet), false);
  assert.equal(validatePaymentSenderWallet("BITCOIN", "bc1invalid0"), false);
});

test("transaction replay keys include network and transfer index and ignore hash case", () => {
  const used = new Set(["BSC:0x" + "ab".repeat(32) + ":0"]);
  assert.throws(() => assertUniqueTransaction("BSC", "0x" + "AB".repeat(32), 0, used), /already been submitted/);
  assert.equal(assertUniqueTransaction("BSC", "0x" + "ab".repeat(32), 1, used).endsWith(":1"), true);
  assert.equal(assertUniqueTransaction("ETHEREUM", "0x" + "ab".repeat(32), 0, used).startsWith("ETHEREUM:"), true);
});
