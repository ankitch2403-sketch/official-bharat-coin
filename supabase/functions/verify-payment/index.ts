import { createClient } from "npm:@supabase/supabase-js@2";
import { requireAdmin } from "../_shared/admin.ts";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";
import { classifyAmount } from "../_shared/workflow-rules.mjs";
import { signPaymentAttestation } from "../_shared/delivery-attestation.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USDT_CONTRACT = "0x55d398326f99059ff775485246999027b3197955";
const lower = (value: unknown) => typeof value === "string" ? value.toLowerCase() : "";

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
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(paymentId)) return json({ error: "Invalid payment ID" }, 400);
    const rpcUrl = Deno.env.get("BSC_RPC_URL");
    const keyId = Deno.env.get("BHRT_DELIVERY_HMAC_KEY_ID") || "";
    const hmacKey = Deno.env.get("BHRT_DELIVERY_HMAC_KEY") || "";
    if (!rpcUrl || !keyId || !/^[0-9a-f]{64}$/i.test(hmacKey)) return json({ error: "BSC verifier is not configured" }, 503);
    const db = createClient(auth.url, auth.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: context, error: contextError } = await db.rpc("get_bhrt_payment_verification_context", { p_payment_id: paymentId });
    if (contextError || !context?.payment || !context?.order || !context?.config) return json({ error: "Payment is not available for verification" }, 409);
    const payment = context.payment;
    const order = context.order;
    const config = context.config;
    if (payment.network !== "BSC" || payment.asset !== "USDT" || order.payment_network !== "BSC" || order.payment_asset !== "USDT") return json({ error: "Only BSC USDT is supported" }, 409);
    if (lower(payment.buyer_wallet) !== lower(order.buyer_wallet) || lower(payment.receiving_address) !== lower(order.receiving_address_snapshot)) return json({ error: "Payment and order details mismatch" }, 409);
    if (lower(config.token_contract) !== USDT_CONTRACT || Number(config.decimals) !== 18 || !Number.isInteger(Number(config.min_confirmations)) || Number(config.min_confirmations) < 1) return json({ error: "Invalid BSC USDT verifier configuration" }, 409);
    const rpc = async (method: string, params: unknown[]) => {
      const response = await fetch(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (!response.ok) throw new Error("RPC unavailable");
      const value = await response.json();
      if (value.error || value.result === undefined) throw new Error("RPC error");
      return value.result;
    };
    const chainId = await rpc("eth_chainId", []);
    if (chainId !== "0x38") return json({ error: "Verifier RPC is not connected to BNB Smart Chain" }, 502);
    const [receipt, transaction, latestBlock] = await Promise.all([
      rpc("eth_getTransactionReceipt", [payment.tx_hash]),
      rpc("eth_getTransactionByHash", [payment.tx_hash]),
      rpc("eth_blockNumber", []),
    ]);
    if (!receipt || !transaction) return json({ error: "Transaction not found on BSC" }, 202);
    if (receipt.status !== "0x1" || lower(receipt.transactionHash) !== lower(payment.tx_hash)) return json({ error: "Blockchain transaction failed or hash did not match" }, 422);
    if (!/^0x[a-f0-9]{64}$/i.test(String(receipt.blockHash || ""))) return json({ error: "BSC RPC returned an invalid receipt block hash" }, 502);
    const canonicalBlock = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
    if (!canonicalBlock || lower(canonicalBlock.hash) !== lower(receipt.blockHash)
        || lower(canonicalBlock.number) !== lower(receipt.blockNumber)) {
      return json({ error: "Payment receipt is not in the canonical BSC chain" }, 202);
    }
    if (lower(transaction.to) !== USDT_CONTRACT || lower(transaction.from) !== lower(payment.buyer_wallet)) return json({ error: "Transaction sender or USDT contract did not match" }, 422);
    const confirmations = Number(BigInt(latestBlock) - BigInt(receipt.blockNumber) + 1n);
    if (!Number.isSafeInteger(confirmations) || confirmations < Number(config.min_confirmations)) return json({ error: "Waiting for required confirmations", confirmations, required: Number(config.min_confirmations) }, 202);
    const matches = (Array.isArray(receipt.logs) ? receipt.logs : []).filter((log: any) => {
      if (lower(log.address) !== USDT_CONTRACT || log.topics?.length !== 3 || lower(log.topics[0]) !== TRANSFER_TOPIC) return false;
      return lower(`0x${String(log.topics[1]).slice(-40)}`) === lower(payment.buyer_wallet) && lower(`0x${String(log.topics[2]).slice(-40)}`) === lower(payment.receiving_address);
    });
    if (matches.length !== 1 || typeof matches[0].data !== "string" || !/^0x[0-9a-f]+$/i.test(matches[0].data)) return json({ error: "Could not identify exactly one matching USDT transfer", matching_transfers: matches.length }, 422);
    const transfer = matches[0];
    const actual = BigInt(transfer.data);
    const expected = BigInt(order.expected_payment_amount_raw);
    if (payment.expected_amount_raw != null && BigInt(payment.expected_amount_raw) !== expected) return json({ error: "Payment and order amounts do not match" }, 409);
    if (actual <= 0n || expected <= 0n) return json({ error: "Invalid payment amount" }, 422);
    const transferIndex = Number(BigInt(transfer.logIndex));
    if (!Number.isSafeInteger(transferIndex) || transferIndex < 0) return json({ error: "Invalid transfer index" }, 422);
    const orderStatus = classifyAmount(actual.toString(), expected.toString());
    const resultCode = orderStatus === "verified" ? "EXACT" : orderStatus === "underpaid" ? "UNDERPAID" : "OVERPAID";
    const exact = orderStatus === "verified";
    const issuedAt = Math.floor(Date.now() / 1000);
    const evidence = {
      key_id: keyId,
      attestation_id: crypto.randomUUID(),
      payment_id: paymentId,
      tx_hash: lower(payment.tx_hash),
      chain_id: 56,
      token_contract: USDT_CONTRACT,
      sender: lower(payment.buyer_wallet),
      recipient: lower(payment.receiving_address),
      amount_raw: actual.toString(),
      transfer_index: transferIndex,
      receipt_status: 1,
      result_code: resultCode,
      confirmations,
      block_hash: lower(receipt.blockHash),
      issued_at: issuedAt,
      expires_at: issuedAt + 120,
    } as const;
    const signature = await signPaymentAttestation(evidence, hmacKey);
    const { error: finalizeError } = await db.rpc("finalize_bhrt_payment_attestation", {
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
    if (finalizeError) return json({ error: "Payment changed or verification could not be saved" }, 409);
    return json({ success: true, payment_id: paymentId, order_id: order.id, status: exact ? "verified_pending_admin_approval" : orderStatus, actual_amount_raw: actual.toString(), expected_amount_raw: expected.toString(), confirmations, message: exact ? "Payment verified. Admin approval is still required." : "Amount mismatch. No token allocation was made." });
  } catch (error) {
    console.error("Payment verification failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Payment verification failed" }, 500);
  }
});
