import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getPaymentMethod } from "../supabase/functions/_shared/payment-methods.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [sql, create, submit, verify, admin, methods, status, html, script] = await Promise.all([
  read("../supabase/migrations/20261228000100_bhrt_multichain_verification.sql"),
  read("../supabase/functions/create-order/index.ts"),
  read("../supabase/functions/submit-payment/index.ts"),
  read("../supabase/functions/verify-payment/index.ts"),
  read("../supabase/functions/admin-payments/index.ts"),
  read("../supabase/functions/payment-methods/index.ts"),
  read("../supabase/functions/order-status/index.ts"),
  read("../index.html"),
  read("../script.js"),
]);

test("every required network and asset dispatches to an independent verifier", () => {
  assert.match(verify, /network === "BSC" \|\| network === "ETHEREUM"/);
  assert.match(verify, /verifyEvmPayment/);
  assert.match(verify, /network === "TRON"/);
  assert.match(verify, /verifyTronPayment/);
  assert.match(verify, /network === "BITCOIN" && asset === "BTC"/);
  assert.match(verify, /verifyBitcoinPayment/);
  for (const [network, asset] of [["BSC", "USDT"], ["BSC", "BNB"], ["TRON", "USDT"], ["TRON", "TRX"], ["ETHEREUM", "ETH"], ["BITCOIN", "BTC"]]) {
    assert.equal(getPaymentMethod(network, asset).asset, asset);
  }
});

test("RPC finalization enforces replay, confirmation, recipient, sender and allocation rules", () => {
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS crypto_payments_network_tx_hash_unique/);
  assert.match(sql, /p_confirmations < v_config\.min_confirmations/);
  assert.match(sql, /lower\(p_sender\) <> lower\(v_sender\)/);
  assert.match(sql, /lower\(p_recipient\) <> lower\(v_payment\.receiving_address\)/);
  assert.match(sql, /'underpaid', 'overpaid'/);
  assert.match(sql, /Only exact independently verified payments can be approved/);
  assert.match(sql, /VALUES \(v_allocation_id, 'BSC', v_receiving_wallet, 'pending'\)/);
});

test("checkout, admin and status functions use the multichain RPCs", () => {
  assert.match(create, /create_bhrt_multichain_order_checkout/);
  assert.match(create, /getTrustedUsdtPerAssetRate/);
  assert.match(submit, /submit_bhrt_multichain_payment/);
  assert.match(verify, /get_bhrt_multichain_payment_verification_context/);
  assert.match(verify, /finalize_bhrt_multichain_payment_attestation/);
  assert.match(admin, /admin_review_bhrt_multichain_payment/);
  assert.match(methods, /get_bhrt_public_payment_methods/);
  assert.match(status, /get_bhrt_order_status/);
  assert.match(script, /functions\.invoke\('order-status'/);
});

test("all payment options remain unavailable in the shipped browser configuration", () => {
  assert.match(html, /value="BSC:USDT" disabled/);
  assert.match(html, /value="BSC:BNB" disabled/);
  assert.match(html, /value="TRON:USDT" disabled/);
  assert.match(html, /value="TRON:TRX" disabled/);
  assert.match(html, /value="ETHEREUM:ETH" disabled/);
  assert.match(html, /value="BITCOIN:BTC" disabled/);
  assert.match(script, /if \(!config\.paymentsEnabled\)/);
});
