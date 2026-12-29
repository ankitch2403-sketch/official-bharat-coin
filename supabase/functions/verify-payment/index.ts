import { createClient } from "npm:@supabase/supabase-js@2";
import { requireAdmin } from "../_shared/admin.ts";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";
import { signPaymentAttestation, signPaymentRejectionAttestation } from "../_shared/delivery-attestation.mjs";
import { verifyBitcoinPayment, verifyEvmPayment, verifyTronPayment } from "../_shared/chain-verifiers.mjs";
import { addressesMatch } from "../_shared/payment-methods.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const lower = (value: unknown) => typeof value === "string" ? value.toLowerCase() : "";
const CONCLUSIVE_REJECTION_REASONS = new Set([
  "transaction_failed", "wrong_sender", "wrong_recipient", "wrong_token_contract",
  "wrong_asset_contract", "matching_transfer_not_found", "ambiguous_matching_transfers",
  "ambiguous_matching_outputs", "zero_amount", "transaction_contract_missing",
  "invalid_native_amount", "invalid_output_amount",
]);

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  const auth = await requireAdmin(req);
  if ("error" in auth) return json({ error: auth.error }, auth.error === "Admin access denied" ? 403 : 401);

  try {
    const body = await req.json();
    const paymentId = String(body.payment_id || "");
    if (!UUID.test(paymentId)) {
      return json({ error: "Invalid payment ID" }, 400);
    }
    const keyId = Deno.env.get("BHRT_DELIVERY_HMAC_KEY_ID") || "";
    const hmacKey = Deno.env.get("BHRT_DELIVERY_HMAC_KEY") || "";
    if (!keyId || !/^[0-9a-f]{64}$/i.test(hmacKey)) return json({ error: "Payment attestation is not configured" }, 503);

    const db = createClient(auth.url, auth.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: context, error: contextError } = await db.rpc("get_bhrt_multichain_payment_verification_context", { p_payment_id: paymentId });
    if (contextError || !context?.payment || !context?.order || !context?.config) {
      return json({ error: "Payment is not available for verification" }, 409);
    }
    const payment = context.payment;
    const order = context.order;
    const config = context.config;
    if (payment.status !== "pending_verification") {
      return json({
        success: true,
        already_finalized: true,
        payment_id: paymentId,
        order_id: order.id,
        status: payment.status,
        confirmations: payment.confirmations,
        transfer_index: payment.transfer_index,
        verification_note: payment.verification_note,
      });
    }
    const network = String(payment.network || "").toUpperCase();
    const asset = String(payment.asset || "").toUpperCase();
    if (network !== String(order.payment_network).toUpperCase() || asset !== String(order.payment_asset).toUpperCase()
        || network !== String(config.network).toUpperCase() || asset !== String(config.asset).toUpperCase()) {
      return json({ error: "Payment, order and network configuration do not match" }, 409);
    }
    const sender = payment.payment_sender_wallet || payment.buyer_wallet;
    const recipient = payment.receiving_address;
    if (!sender || !recipient
        || !addressesMatch(network, sender, order.payment_sender_wallet || order.buyer_wallet)
        || !addressesMatch(network, recipient, order.receiving_address_snapshot)
        || !addressesMatch(network, recipient, config.receiving_address)) {
      return json({ error: "Payment sender or receiving address does not match the order configuration" }, 409);
    }

    const common = {
      txHash: payment.tx_hash,
      sender,
      recipient,
      tokenContract: config.token_contract || null,
      expectedRaw: String(order.expected_payment_amount_raw),
      minConfirmations: Number(config.min_confirmations),
    };
    let result: any;
    if (network === "BSC" || network === "ETHEREUM") {
      result = await verifyEvmPayment({
        ...common,
        network,
        asset,
        providerUrl: network === "BSC" ? Deno.env.get("BSC_RPC_URL") : Deno.env.get("ETHEREUM_RPC_URL"),
      });
    } else if (network === "TRON") {
      result = await verifyTronPayment({
        ...common,
        asset,
        providerUrl: Deno.env.get("TRON_API_URL"),
        apiKey: Deno.env.get("TRON_API_KEY") || "",
      });
    } else if (network === "BITCOIN" && asset === "BTC") {
      result = await verifyBitcoinPayment({ ...common, providerUrl: Deno.env.get("BITCOIN_API_URL") });
    } else {
      return json({ error: "Unsupported payment method" }, 409);
    }

    if (result.status === "pending_verification") {
      const note = `Pending verification (${network} ${asset}): ${result.reason}${result.confirmations !== undefined ? ` (${result.confirmations}/${config.min_confirmations} confirmations)` : ""}`;
      await db.rpc("record_bhrt_payment_verification_attempt", {
        p_payment_id: paymentId,
        p_confirmations: Number.isSafeInteger(result.confirmations) ? result.confirmations : 0,
        p_note: note,
      });
      return json({ success: false, ...result, payment_id: paymentId }, 202);
    }

    if (result.status === "rejected") {
      const receiptStatusNum = result.receipt_status;
      const isConclusive = result.conclusive === true
        && CONCLUSIVE_REJECTION_REASONS.has(result.reason)
        && Number.isSafeInteger(result.confirmations)
        && result.confirmations >= Number(config.min_confirmations)
        && /^[0-9a-f]{64}$/i.test(String(result.block_hash || "").replace(/^0x/i, ""))
        && Number.isInteger(receiptStatusNum)
        && (result.reason === "transaction_failed" ? receiptStatusNum === 0 : receiptStatusNum === 1);

      if (isConclusive) {
        const issuedAt = Math.floor(Date.now() / 1000);
        const rejection = {
          key_id: keyId,
          attestation_id: crypto.randomUUID(),
          payment_id: paymentId,
          tx_hash: lower(payment.tx_hash),
          chain_id: result.chain_id,
          token_contract: result.token_contract || "native",
          sender: result.sender,
          recipient: result.recipient,
          receipt_status: Number(result.receipt_status),
          reason_code: result.reason,
          confirmations: Number.isSafeInteger(result.confirmations) ? result.confirmations : 0,
          block_hash: result.block_hash,
          issued_at: issuedAt,
          expires_at: issuedAt + 120,
        } as const;
        const signature = await signPaymentRejectionAttestation(rejection, hmacKey);
        const { error: rejectError } = await db.rpc("reject_bhrt_multichain_payment_attestation", {
          p_key_id: rejection.key_id,
          p_attestation_id: rejection.attestation_id,
          p_payment_id: rejection.payment_id,
          p_tx_hash: rejection.tx_hash,
          p_chain_id: rejection.chain_id,
          p_token_contract: rejection.token_contract,
          p_sender: rejection.sender,
          p_recipient: rejection.recipient,
          p_receipt_status: rejection.receipt_status,
          p_reason_code: rejection.reason_code,
          p_confirmations: rejection.confirmations,
          p_block_hash: rejection.block_hash,
          p_issued_at: rejection.issued_at,
          p_expires_at: rejection.expires_at,
          p_signature: signature,
        });
        if (!rejectError) {
          return json({ success: false, ...result, payment_id: paymentId, finalized_rejection: true }, 422);
        }
        console.error("Signed rejection RPC failed", rejectError.code);
      }

      const note = `Verification check failed (${network} ${asset}): ${result.reason}`;
      await db.rpc("record_bhrt_payment_verification_attempt", {
        p_payment_id: paymentId,
        p_confirmations: Number.isSafeInteger(result.confirmations) ? result.confirmations : 0,
        p_note: note,
      });
      const isConfigError = result.reason === "wrong_network" || result.reason === "invalid_token_contract_configuration";
      return json({ success: false, ...result, payment_id: paymentId }, isConfigError ? 502 : 422);
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const evidence = {
      key_id: keyId,
      attestation_id: crypto.randomUUID(),
      payment_id: paymentId,
      tx_hash: lower(payment.tx_hash),
      chain_id: result.chain_id,
      token_contract: result.token_contract || "native",
      sender: result.sender,
      recipient: result.recipient,
      amount_raw: result.actual_amount_raw,
      transfer_index: result.transfer_index,
      receipt_status: 1,
      result_code: result.status === "verified" ? "EXACT" : result.status === "underpaid" ? "UNDERPAID" : "OVERPAID",
      confirmations: result.confirmations,
      block_hash: result.block_hash,
      issued_at: issuedAt,
      expires_at: issuedAt + 120,
    } as const;
    const signature = await signPaymentAttestation(evidence, hmacKey);
    const { error: finalizeError } = await db.rpc("finalize_bhrt_multichain_payment_attestation", {
      p_key_id: evidence.key_id,
      p_attestation_id: evidence.attestation_id,
      p_payment_id: evidence.payment_id,
      p_tx_hash: evidence.tx_hash,
      p_chain_id: evidence.chain_id,
      p_token_contract: evidence.token_contract,
      p_sender: evidence.sender,
      p_recipient: evidence.recipient,
      p_amount_raw: evidence.amount_raw,
      p_transfer_index: evidence.transfer_index,
      p_receipt_status: evidence.receipt_status,
      p_result_code: evidence.result_code,
      p_confirmations: evidence.confirmations,
      p_block_hash: evidence.block_hash,
      p_issued_at: evidence.issued_at,
      p_expires_at: evidence.expires_at,
      p_signature: signature,
    });
    if (finalizeError) {
      const { data: latest } = await db.rpc("get_bhrt_multichain_payment_verification_context", { p_payment_id: paymentId });
      if (latest?.payment && latest.payment.status !== "pending_verification") {
        return json({
          success: true,
          already_finalized: true,
          payment_id: paymentId,
          order_id: latest.order?.id,
          status: latest.payment.status,
          confirmations: latest.payment.confirmations,
          transfer_index: latest.payment.transfer_index,
        });
      }
      return json({ error: "Payment changed or verification could not be saved" }, 409);
    }
    return json({ success: true, payment_id: paymentId, order_id: order.id, ...result }, 200);
  } catch (error) {
    console.error("Payment verification failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Payment verification failed" }, 500);
  }
});
