import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  BHRT_CONTRACT,
  IS_TAX_EXEMPT_SELECTOR,
  TAX_ENABLED_SELECTOR,
  checkBhrtDeliveryTaxSafety,
  decodeBoolResult,
  encodeIsTaxExemptCall,
  evaluateDeliveryTaxSafety,
} from "../delivery-tax.mjs";

const OWNER = "0x2901fb75268dc9679a6f32c9f3281561a1dce171";
const NON_EXEMPT_TREASURY = "0xA840bcA1db5338e4570B31353A1B0f2bD221531A";
const BUYER = "0x1111111111111111111111111111111111111111";
const BOOL_TRUE = `0x${"0".repeat(63)}1`;
const BOOL_FALSE = `0x${"0".repeat(64)}`;

test("encodeIsTaxExemptCall encodes exact ABI calldata and rejects invalid addresses", () => {
  assert.equal(
    encodeIsTaxExemptCall(OWNER),
    `${IS_TAX_EXEMPT_SELECTOR}${"0".repeat(24)}2901fb75268dc9679a6f32c9f3281561a1dce171`,
  );
  assert.throws(() => encodeIsTaxExemptCall("not-an-address"), /Invalid EVM address/);
  assert.throws(() => encodeIsTaxExemptCall("0x1234"), /Invalid EVM address/);
});

test("decodeBoolResult strictly accepts 32-byte 0 or 1 and rejects malformed values", () => {
  assert.equal(decodeBoolResult(BOOL_TRUE), true);
  assert.equal(decodeBoolResult(BOOL_FALSE), false);
  assert.throws(() => decodeBoolResult("0x1"), /Malformed/);
  assert.throws(() => decodeBoolResult(`0x${"0".repeat(63)}2`), /Non-boolean/);
  assert.throws(() => decodeBoolResult(null), /Malformed/);
});

test("evaluateDeliveryTaxSafety allows tax-exempt sender, exempt recipient, or disabled tax", () => {
  assert.deepEqual(
    evaluateDeliveryTaxSafety({ taxEnabled: false, fromExempt: false, toExempt: false }),
    { safe: true, reason: "tax_disabled" },
  );
  assert.deepEqual(
    evaluateDeliveryTaxSafety({ taxEnabled: true, fromExempt: true, toExempt: false }),
    { safe: true, reason: "sender_tax_exempt" },
  );
  assert.deepEqual(
    evaluateDeliveryTaxSafety({ taxEnabled: true, fromExempt: false, toExempt: true }),
    { safe: true, reason: "recipient_tax_exempt" },
  );
});

test("evaluateDeliveryTaxSafety fails safely when tax is enabled and neither wallet is exempt", () => {
  assert.deepEqual(
    evaluateDeliveryTaxSafety({ taxEnabled: true, fromExempt: false, toExempt: false }),
    { safe: false, reason: "non_exempt_delivery_would_incur_tax" },
  );
});

test("checkBhrtDeliveryTaxSafety accepts owner wallet and rejects non-exempt treasury while tax is active", async () => {
  const makeRpc = ({ taxEnabled, exemptions, calls = [] }) => async (method, params) => {
    assert.equal(method, "eth_call");
    const call = params[0];
    assert.equal(call.to, BHRT_CONTRACT);
    calls.push(call.data);
    if (call.data === TAX_ENABLED_SELECTOR) return taxEnabled ? BOOL_TRUE : BOOL_FALSE;
    for (const [addr, isExempt] of Object.entries(exemptions)) {
      if (call.data === encodeIsTaxExemptCall(addr)) return isExempt ? BOOL_TRUE : BOOL_FALSE;
    }
    return BOOL_FALSE;
  };

  const exemptions = { [OWNER]: true, [BHRT_CONTRACT]: true, [NON_EXEMPT_TREASURY]: false, [BUYER]: false };

  const ownerResult = await checkBhrtDeliveryTaxSafety({
    rpc: makeRpc({ taxEnabled: true, exemptions }),
    from: OWNER,
    to: BUYER,
  });
  assert.deepEqual(ownerResult, { safe: true, reason: "sender_tax_exempt" });

  const contractResult = await checkBhrtDeliveryTaxSafety({
    rpc: makeRpc({ taxEnabled: true, exemptions }),
    from: BHRT_CONTRACT,
    to: BUYER,
  });
  assert.deepEqual(contractResult, { safe: true, reason: "sender_tax_exempt" });

  const recipientExemptResult = await checkBhrtDeliveryTaxSafety({
    rpc: makeRpc({ taxEnabled: true, exemptions: { ...exemptions, [BUYER]: true } }),
    from: NON_EXEMPT_TREASURY,
    to: BUYER,
  });
  assert.deepEqual(recipientExemptResult, { safe: true, reason: "recipient_tax_exempt" });

  const nonExemptResult = await checkBhrtDeliveryTaxSafety({
    rpc: makeRpc({ taxEnabled: true, exemptions }),
    from: NON_EXEMPT_TREASURY,
    to: BUYER,
  });
  assert.deepEqual(nonExemptResult, { safe: false, reason: "non_exempt_delivery_would_incur_tax" });

  const taxOffCalls = [];
  const taxOffResult = await checkBhrtDeliveryTaxSafety({
    rpc: makeRpc({ taxEnabled: false, exemptions, calls: taxOffCalls }),
    from: NON_EXEMPT_TREASURY,
    to: BUYER,
  });
  assert.deepEqual(taxOffResult, { safe: true, reason: "tax_disabled" });
  assert.deepEqual(taxOffCalls, [TAX_ENABLED_SELECTOR]);
});

test("checkBhrtDeliveryTaxSafety fails closed on RPC errors and malformed responses", async () => {
  await assert.rejects(
    () => checkBhrtDeliveryTaxSafety({
      rpc: async () => { throw new Error("RPC unavailable"); },
      from: OWNER,
      to: BUYER,
    }),
    /RPC unavailable/,
  );

  for (const bad of ["0x", "0x1", null, `0x${"0".repeat(63)}2`]) {
    await assert.rejects(
      () => checkBhrtDeliveryTaxSafety({
        rpc: async () => bad,
        from: OWNER,
        to: BUYER,
      }),
      /Malformed|Non-boolean/,
    );
  }
});

test("verify-delivery calls checkBhrtDeliveryTaxSafety before signing attestations", () => {
  const src = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../verify-delivery/index.ts"),
    "utf8",
  );
  const taxIdx = src.indexOf("checkBhrtDeliveryTaxSafety(");
  const signIdx = src.indexOf("signDeliveryAttestation(");
  assert.ok(taxIdx > 0, "verify-delivery must call checkBhrtDeliveryTaxSafety");
  assert.ok(signIdx > taxIdx, "tax safety check must run before signDeliveryAttestation");
  assert.match(src, /409/);
});
