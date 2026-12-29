import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";
import {
  canonicalDeliveryAttestation,
  canonicalPaymentAttestation,
  canonicalPaymentRejectionAttestation,
  signDeliveryAttestation,
  signPaymentAttestation,
  signPaymentRejectionAttestation,
} from "../supabase/functions/_shared/delivery-attestation.mjs";
import {
  addressesMatch,
  decimalToRaw,
  getPaymentMethod,
  rawToDecimal,
  validateBhrtReceivingWallet,
  validatePaymentSenderWallet,
  validateTxHash,
} from "../supabase/functions/_shared/payment-methods.mjs";
import {
  assertCanAllocate,
  assertOrderCanAcceptPayment,
  assertUniqueTransaction,
  calculateBhrtQuote,
} from "../supabase/functions/_shared/workflow-rules.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("all Edge Function TypeScript files strip and parse cleanly without syntax errors", async () => {
  const tsFiles = [
    "../supabase/functions/_shared/http.ts",
    "../supabase/functions/_shared/admin.ts",
    "../supabase/functions/create-order/index.ts",
    "../supabase/functions/submit-payment/index.ts",
    "../supabase/functions/verify-payment/index.ts",
    "../supabase/functions/payment-methods/index.ts",
    "../supabase/functions/order-status/index.ts",
    "../supabase/functions/admin-payments/index.ts",
    "../supabase/functions/verify-delivery/index.ts",
  ];
  for (const file of tsFiles) {
    const source = await read(file);
    const js = stripTypeScriptTypes(source, { mode: "transform" });
    // Parse as ES module via SourceTextModule? Fallback: validate no obvious syntax error using vm.compileFunction check on stripped imports.
    const syntaxCheckable = js
      .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
      .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, "");
    new vm.Script(syntaxCheckable, { filename: file });
  }
});

test("delivery, payment, and rejection attestations use separate domain tags and HMAC keys", async () => {
  const keyHex = "01".repeat(32);
  const id1 = "11111111-1111-4111-8111-111111111111";
  const id2 = "22222222-2222-4222-8222-222222222222";
  const now = 1_800_000_000;

  const delivery = {
    key_id: "k1", attestation_id: id1, outcome: "confirmed", delivery_id: id2,
    tx_hash: `0x${"a".repeat(64)}`, chain_id: 56,
    contract: "0x8e5d54b988062f962bb6e353044df73c91cb088f",
    treasury: "0xA840bcA1db5338e4570B31353A1B0f2bD221531A",
    destination: "0x1111111111111111111111111111111111111111",
    amount_raw: "1000000000000000000000", receipt_status: 1, result_code: "SUCCESS",
    confirmations: 15, block_hash: `0x${"b".repeat(64)}`, issued_at: now, expires_at: now + 120,
  };
  const payment = {
    key_id: "k1", attestation_id: id1, payment_id: id2,
    tx_hash: "c".repeat(64), chain_id: 728126428,
    token_contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    sender: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW",
    recipient: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW",
    amount_raw: "50000000", transfer_index: 0, receipt_status: 1, result_code: "EXACT",
    confirmations: 20, block_hash: "d".repeat(64), issued_at: now, expires_at: now + 120,
  };
  const rejection = {
    key_id: "k1", attestation_id: id1, payment_id: id2,
    tx_hash: "c".repeat(64), chain_id: 728126428,
    token_contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    sender: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW",
    recipient: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW",
    receipt_status: 0, reason_code: "transaction_failed",
    confirmations: 20, block_hash: "d".repeat(64), issued_at: now, expires_at: now + 120,
  };

  assert.ok(canonicalDeliveryAttestation(delivery).startsWith("bhrt-delivery-attestation-v1|"));
  assert.ok(canonicalPaymentAttestation(payment).startsWith("bhrt-payment-attestation-v1|"));
  assert.ok(canonicalPaymentRejectionAttestation(rejection).startsWith("bhrt-payment-rejection-v1|"));

  const [s1, s2, s3] = await Promise.all([
    signDeliveryAttestation(delivery, keyHex),
    signPaymentAttestation(payment, keyHex),
    signPaymentRejectionAttestation(rejection, keyHex),
  ]);
  for (const sig of [s1, s2, s3]) assert.match(sig, /^[0-9a-f]{64}$/);
  assert.notEqual(s1, s2);
  assert.notEqual(s2, s3);
  assert.notEqual(s1, s3);
  // Reason code is bound to signature
  const s3b = await signPaymentRejectionAttestation({ ...rejection, reason_code: "wrong_sender" }, keyHex);
  assert.notEqual(s3, s3b);
  assert.throws(() => canonicalPaymentRejectionAttestation({ ...rejection, reason_code: "wrong_network" }), /rejection reason/);
});

test("addressesMatch preserves case-sensitivity for TRON/legacy BTC and case-insensitivity for EVM/bech32", () => {
  assert.equal(addressesMatch("BSC", "0xABCD", "0xabcd"), true);
  assert.equal(addressesMatch("ETHEREUM", "0xABCD", "0xabcd"), true);
  assert.equal(addressesMatch("BITCOIN", "BC1Q8ZDUF88QYAZY27RNZA6KTJNGX7PEPJC", "bc1q8zduf88qyazy27rnza6ktjngx7pepjc"), true);
  assert.equal(addressesMatch("TRON", "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", "tmj5h6c9pd47sjn8wxvb7skpmwrrbgc2vw"), false);
  assert.equal(addressesMatch("BITCOIN", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "1a1zp1ep5qgefi2dmptftl5slmv7divfna"), false);
});

test("all six payment methods complete the quote -> submit -> verify -> allocate lifecycle rules", () => {
  const bhrtDest = "0x1111111111111111111111111111111111111111";
  const cases = [
    ["BSC", "USDT", "0x2222222222222222222222222222222222222222", `0x${"1".repeat(64)}`, "100.5", 18],
    ["BSC", "BNB", "0x2222222222222222222222222222222222222222", `0x${"2".repeat(64)}`, "0.25", 18],
    ["TRON", "USDT", "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", "3".repeat(64), "55.556", 6],
    ["TRON", "TRX", "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", "4".repeat(64), "420.123456", 6],
    ["ETHEREUM", "ETH", "0x2222222222222222222222222222222222222222", `0x${"5".repeat(64)}`, "0.05", 18],
    ["BITCOIN", "BTC", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "6".repeat(64), "0.00123456", 8],
  ];
  const seenKeys = new Set();
  for (const [network, asset, sender, txHash, amt, decimals] of cases) {
    const method = getPaymentMethod(network, asset);
    assert.equal(method.decimals, decimals);
    assert.equal(validateBhrtReceivingWallet(bhrtDest), true);
    assert.equal(validatePaymentSenderWallet(network, sender), true);
    assert.equal(validateTxHash(network, txHash), true);
    const quote = calculateBhrtQuote("200000"); // 55.556 USDT -> 5% bonus -> 210,000 BHRT
    assert.equal(quote.bonusPercent, 5);
    assert.equal(quote.totalUnits, 210_000n * 10n ** 18n);
    const expectedRaw = decimalToRaw(amt, decimals);
    assert.equal(decimalToRaw(rawToDecimal(expectedRaw, decimals), decimals), expectedRaw);
    const order = {
      status: "pending_payment",
      quote_expires_at: new Date(Date.now() + 60_000).toISOString(),
      payment_network: network,
      payment_asset: asset,
      bhrt_receiving_wallet: bhrtDest,
    };
    assert.equal(assertOrderCanAcceptPayment(order), true);
    const key = assertUniqueTransaction(network, txHash, 0, seenKeys);
    seenKeys.add(key);
    assert.throws(() => assertUniqueTransaction(network, txHash.toUpperCase(), 0, seenKeys), /already been submitted/);
    assert.equal(assertCanAllocate({
      paymentStatus: "verified", orderStatus: "verified",
      existingAllocation: false, actualRaw: expectedRaw, expectedRaw,
    }), true);
    assert.throws(() => assertCanAllocate({
      paymentStatus: "underpaid", orderStatus: "underpaid",
      existingAllocation: false, actualRaw: expectedRaw - 1n, expectedRaw,
    }), /verified exact/);
    assert.throws(() => assertCanAllocate({
      paymentStatus: "verified", orderStatus: "verified",
      existingAllocation: true, actualRaw: expectedRaw, expectedRaw,
    }), /already exists/);
  }
});

test("SQL migrations are balanced, use hardened search_path, preserve addresses and enable multichain delivery", async () => {
  const files = [
    "../supabase/migrations/20261219143000_bhrt_presale_atomic_workflows.sql",
    "../supabase/migrations/20261227000100_bhrt_multichain_checkout.sql",
    "../supabase/migrations/20261228000100_bhrt_multichain_verification.sql",
    "../supabase/migrations/20261228000200_bhrt_multichain_fixes.sql",
    "../supabase/migrations/20261228000300_bhrt_launch_hardening.sql",
  ];
  for (const file of files) {
    const sql = await read(file);
    // Dollar-quote delimiters must occur in pairs.
    for (const tag of ["$function$", "$extension_check$", "$config_check$", "$revoke_column_and_sequence_acl$"]) {
      const count = sql.split(tag).length - 1;
      assert.equal(count % 2, 0, `Unbalanced ${tag} in ${file}`);
    }
    // Strip line comments before counting SECURITY DEFINER clauses.
    const sqlNoComments = sql.replace(/--.*$/gm, "");
    const definerMatches = sqlNoComments.match(/SECURITY DEFINER/g) || [];
    const searchPathMatches = sqlNoComments.match(/SET search_path TO 'pg_catalog', 'pg_temp'/g) || [];
    assert.ok(searchPathMatches.length >= definerMatches.length, `Missing hardened search_path in ${file}`);
    // Never enable payment methods inside migrations.
    assert.doesNotMatch(sql, /SET\s+enabled\s*=\s*true/i, `Migration must not enable payment methods: ${file}`);
  }
  const fixes = await read("../supabase/migrations/20261228000200_bhrt_multichain_fixes.sql");
  assert.match(fixes, /ALTER COLUMN asset_to_usdt_rate TYPE numeric\(36,18\)/);
  assert.match(fixes, /v_payment\.network IS DISTINCT FROM v_order\.payment_network/);
  assert.match(fixes, /'BITCOIN' AND v_payment\.asset = 'BTC'/);
  assert.match(fixes, /record_bhrt_payment_verification_attempt/);
  assert.match(fixes, /reject_bhrt_multichain_payment_attestation/);
  assert.match(fixes, /REVOKE ALL ON FUNCTION public\.admin_review_bhrt_multichain_payment\(uuid, text, text\) FROM PUBLIC, anon, service_role;/);

  const hardening = await read("../supabase/migrations/20261228000300_bhrt_launch_hardening.sql");
  assert.match(hardening, /bhrt_amount_raw::text/);
  assert.match(hardening, /p_tx_hash IS NULL OR p_tx_hash !~\*/);
  assert.match(hardening, /AND network = 'BSC' AND status IN \('pending', 'failed'\)/);
  assert.match(hardening, /v_config\.enabled IS DISTINCT FROM true/);
  assert.match(hardening, /p_confirmations < v_config\.min_confirmations/);
  assert.match(hardening, /Rejection reason does not match receipt status/);
  assert.match(hardening, /GRANT EXECUTE ON FUNCTION public\.admin_get_bhrt_delivery_context\(uuid\) TO authenticated;/);

  const [verifyDelivery, verifyPayment] = await Promise.all([
    read("../supabase/functions/verify-delivery/index.ts"),
    read("../supabase/functions/verify-payment/index.ts"),
  ]);
  assert.match(verifyDelivery, /delivery\.network !== "BSC"/);
  assert.match(verifyDelivery, /typeof allocation\.bhrt_amount_raw !== "string"/);
  assert.match(verifyPayment, /result\.confirmations >= Number\(config\.min_confirmations\)/);
  assert.match(verifyPayment, /Number\.isInteger\(receiptStatusNum\)/);
  assert.match(verifyPayment, /result\.reason === "transaction_failed" \? receiptStatusNum === 0 : receiptStatusNum === 1/);
});

test("checkout UI and admin dashboard avoid secret exposure, external QR leaks and broken direct table reads", async () => {
  const [html, script, adminHtml, appConfig] = await Promise.all([
    read("../index.html"),
    read("../script.js"),
    read("../presale-admin/index.html"),
    read("../app-config.js"),
  ]);
  assert.doesNotMatch(script, /api\.qrserver\.com/);
  assert.doesNotMatch(html, /api\.qrserver\.com/);
  assert.match(html, /id="quotePreview"/);
  assert.match(html, /id="paymentStatusCard"/);
  assert.match(html, /id="refreshStatusButton"/);
  assert.match(appConfig, /paymentsEnabled:\s*false/);
  assert.doesNotMatch(adminHtml, /\.from\("crypto_payments"\)/);
  assert.match(adminHtml, /callFunction\("admin-payments"/);
  assert.match(adminHtml, /callFunction\("verify-payment"/);
  assert.match(adminHtml, /callFunction\("verify-delivery"/);
  for (const source of [html, script, adminHtml, appConfig]) {
    assert.doesNotMatch(source, /service_role|SUPABASE_SERVICE_ROLE_KEY|BHRT_DELIVERY_HMAC_KEY/);
  }
});

test("transparency and legal pages expose verifiable facts, valid JSON-LD, and honest disclosures", async () => {
  const [indexHtml, transparencyHtml, legalHtml] = await Promise.all([
    read("../index.html"),
    read("../transparency.html"),
    read("../legal.html"),
  ]);
  assert.match(indexHtml, /href="transparency\.html"/);
  assert.match(indexHtml, /href="legal\.html"/);
  assert.match(transparencyHtml, /0x8e5D54b988062f962Bb6E353044Df73c91Cb088F/);
  assert.match(transparencyHtml, /1,000,000,000 BHRT/);
  assert.match(transparencyHtml, /400,000,000 BHRT/);
  assert.match(transparencyHtml, /0x2901fb75268dc9679a6f32c9f3281561a1dce171/);
  assert.match(transparencyHtml, /not renounced/i);
  assert.match(transparencyHtml, /Not Independently Audited/);
  assert.match(transparencyHtml, /0\.27778 USDT/);
  assert.match(transparencyHtml, /bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt/);
  assert.match(transparencyHtml, /TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW/);
  assert.match(transparencyHtml, /TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t/);
  assert.match(transparencyHtml, /0x55d398326f99059fF775485246999027B3197955/);
  assert.match(transparencyHtml, /0xA840bcA1db5338e4570B31353A1B0f2bD221531A/);
  assert.match(legalHtml, /Privacy Policy/);
  assert.match(legalHtml, /Risk Disclosures/);
  // Validate embedded JSON-LD and machine-readable summary parse cleanly
  const ldMatch = transparencyHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch, "Missing JSON-LD block");
  assert.equal(JSON.parse(ldMatch[1]).dateModified, "2026-12-28");
  const jsonMatch = transparencyHtml.match(/id="transparencyJson">([\s\S]*?)<\/pre>/);
  assert.ok(jsonMatch, "Missing machine-readable JSON summary");
  const summary = JSON.parse(jsonMatch[1]);
  assert.equal(summary.presale.public_payments_enabled, false);
  assert.equal(summary.token.independent_audit_published, false);
  assert.equal(summary.token.ownership_renounced, false);
  for (const page of [transparencyHtml, legalHtml]) {
    assert.doesNotMatch(page, /api\.qrserver\.com|service_role|BHRT_DELIVERY_HMAC_KEY/);
  }
});
