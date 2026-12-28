import test from "node:test";
import assert from "node:assert/strict";
import {
  getPaymentMethod, decimalToRaw, rawToDecimal, validateTxHash,
  validateReceivingWallet, classifyRawAmount
} from "../supabase/functions/_shared/payment-methods.mjs";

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
