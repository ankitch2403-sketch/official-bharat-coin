import { createClient } from "npm:@supabase/supabase-js@2";
import { createAdminRpcClient, requireAdmin } from "../_shared/admin.ts";
import { checkOrigin, corsHeaders, isTxHash, json as jsonResponse } from "../_shared/http.ts";
import { parseIntegerTokenRaw } from "../_shared/workflow-rules.mjs";
import { signDeliveryAttestation } from "../_shared/delivery-attestation.mjs";
import { BHRT_CONTRACT, checkBhrtDeliveryTaxSafety } from "../_shared/delivery-tax.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const lower = (value: unknown) => typeof value === "string" ? value.toLowerCase() : "";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  const auth = await requireAdmin(req);
  if ("error" in auth) return json({ error: auth.error }, auth.error === "Admin access denied" ? 403 : 401);
  try {
    const deliveryId = String((await req.json()).delivery_id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deliveryId)) return json({ error: "Invalid delivery ID" }, 400);
    const rpcUrl = Deno.env.get("BSC_RPC_URL");
    const treasury = Deno.env.get("BHRT_TREASURY_ADDRESS") || "";
    const keyId = Deno.env.get("BHRT_DELIVERY_HMAC_KEY_ID") || "";
    const hmacKey = Deno.env.get("BHRT_DELIVERY_HMAC_KEY") || "";
    if (!rpcUrl || !/^0x[a-fA-F0-9]{40}$/.test(treasury) || !keyId || !/^[0-9a-f]{64}$/i.test(hmacKey)) {
      return json({ error: "BHRT delivery verifier is not configured" }, 503);
    }
    const db = createAdminRpcClient(auth.url, auth.serviceKey, auth.token);
    const serviceDb = createClient(auth.url, auth.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: context, error: contextError } = await db.rpc("admin_get_bhrt_delivery_context", { p_delivery_id: deliveryId });
    if (contextError || !context?.delivery || !context?.allocation) return json({ error: "Delivery not found" }, 404);
    const delivery = context.delivery;
    const allocation = context.allocation;
    if (delivery.network !== "BSC") return json({ error: "Delivery network must be BSC" }, 409);
    if (delivery.status !== "submitted" || !isTxHash(delivery.tx_hash)) return json({ error: "Record a delivery transaction before verification" }, 409);
    if (typeof allocation.bhrt_amount_raw !== "string") return json({ error: "Delivery allocation amount must be an exact decimal string" }, 500);
    const confirmationsRequired = Number(Deno.env.get("BSC_DELIVERY_MIN_CONFIRMATIONS") || "12");
    if (!Number.isInteger(confirmationsRequired) || confirmationsRequired < 12) return json({ error: "Delivery confirmation setting is invalid" }, 500);
    const rpc = async (method: string, params: unknown[]) => {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("RPC unavailable");
      const value = await response.json();
      if (value.error || value.result === undefined) throw new Error("RPC error");
      return value.result;
    };
    const chainId = await rpc("eth_chainId", []);
    if (lower(chainId) !== "0x38") return json({ error: "Verifier RPC is not connected to BNB Smart Chain" }, 502);
    const taxSafety = await checkBhrtDeliveryTaxSafety({
      rpc,
      contractAddress: BHRT_CONTRACT,
      from: treasury,
      to: delivery.destination_wallet,
    });
    if (!taxSafety.safe) {
      return json({
        error: "Delivery source wallet is not tax-exempt while BHRT transfer tax is enabled; delivery would deduct 0.5% and fail exact-amount verification",
        reason: taxSafety.reason,
      }, 409);
    }
    const [receipt, latestBlock] = await Promise.all([
      rpc("eth_getTransactionReceipt", [delivery.tx_hash]), rpc("eth_blockNumber", []),
    ]);
    if (!receipt) return json({ error: "Delivery transaction not found on BSC" }, 202);
    if (lower(receipt.transactionHash) !== lower(delivery.tx_hash)
        || !/^0x[a-f0-9]{64}$/i.test(String(receipt.blockHash || ""))
        || !/^0x[a-f0-9]+$/i.test(String(receipt.blockNumber || ""))
        || !/^0x[a-f0-9]+$/i.test(String(latestBlock || ""))) {
      return json({ error: "BSC RPC returned inconsistent receipt evidence" }, 502);
    }
    const canonicalBlock = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
    if (!canonicalBlock || lower(canonicalBlock.hash) !== lower(receipt.blockHash)
        || lower(canonicalBlock.number) !== lower(receipt.blockNumber)) {
      return json({ error: "Delivery receipt is not in the canonical BSC chain" }, 202);
    }
    const confirmations = Number(BigInt(latestBlock) - BigInt(receipt.blockNumber) + 1n);
    if (!Number.isSafeInteger(confirmations) || confirmations < confirmationsRequired) return json({ error: "Waiting for delivery confirmations", confirmations, required: confirmationsRequired }, 202);
    const expectedTo = lower(delivery.destination_wallet);
    const expectedFrom = lower(treasury);
    const expectedAmount = parseIntegerTokenRaw(allocation.bhrt_amount_raw);
    const receiptStatus = receipt.status === "0x1" ? 1 : receipt.status === "0x0" ? 0 : -1;
    if (receiptStatus < 0) return json({ error: "BSC receipt has an invalid status" }, 502);
    let resultCode: "SUCCESS" | "REVERTED" | "INVALID_TRANSFER";
    if (receiptStatus === 0) {
      resultCode = "REVERTED";
    } else {
      const matches = (Array.isArray(receipt.logs) ? receipt.logs : []).filter((log: any) => {
        if (!log || log.removed === true || lower(log.address) !== BHRT_CONTRACT || !Array.isArray(log.topics) || log.topics.length !== 3 || lower(log.topics[0]) !== TRANSFER_TOPIC || typeof log.data !== "string") return false;
        if (!/^0x0{24}[0-9a-f]{40}$/i.test(String(log.topics[1])) || !/^0x0{24}[0-9a-f]{40}$/i.test(String(log.topics[2])) || !/^0x[0-9a-f]{1,64}$/i.test(log.data)) return false;
        const from = lower(`0x${String(log.topics[1]).slice(-40)}`);
        const to = lower(`0x${String(log.topics[2]).slice(-40)}`);
        try { return from === expectedFrom && to === expectedTo && BigInt(log.data) === expectedAmount; } catch { return false; }
      });
      resultCode = matches.length === 1 ? "SUCCESS" : "INVALID_TRANSFER";
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const evidence = {
      key_id: keyId,
      attestation_id: crypto.randomUUID(),
      outcome: resultCode === "SUCCESS" ? "confirmed" : "failed",
      delivery_id: deliveryId,
      tx_hash: lower(delivery.tx_hash),
      chain_id: 56,
      contract: BHRT_CONTRACT,
      treasury: expectedFrom,
      destination: expectedTo,
      amount_raw: expectedAmount.toString(),
      receipt_status: receiptStatus,
      result_code: resultCode,
      confirmations,
      block_hash: lower(receipt.blockHash),
      issued_at: issuedAt,
      expires_at: issuedAt + 120,
    } as const;
    const signature = await signDeliveryAttestation(evidence, hmacKey);
    const { error } = await serviceDb.rpc("finalize_bhrt_delivery_attestation", {
      p_key_id: evidence.key_id,
      p_attestation_id: evidence.attestation_id,
      p_outcome: evidence.outcome,
      p_delivery_id: evidence.delivery_id,
      p_tx_hash: evidence.tx_hash,
      p_chain_id: evidence.chain_id,
      p_contract: evidence.contract,
      p_treasury: evidence.treasury,
      p_destination: evidence.destination,
      p_amount_raw: evidence.amount_raw,
      p_receipt_status: evidence.receipt_status,
      p_result_code: evidence.result_code,
      p_confirmations: evidence.confirmations,
      p_block_hash: evidence.block_hash,
      p_issued_at: evidence.issued_at,
      p_expires_at: evidence.expires_at,
      p_signature: signature,
    });
    if (error) {
      console.error("Delivery attestation was rejected", error.code);
      return json({ error: "Delivery changed or verification could not be saved" }, 409);
    }
    if (resultCode !== "SUCCESS") return json({ error: "Delivery transaction is conclusively invalid and can be corrected and retried", status: "failed", confirmations }, 422);
    return json({ success: true, status: "delivered", confirmations });
  } catch (error) {
    console.error("Delivery verification failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Delivery verification failed" }, 500);
  }
});
