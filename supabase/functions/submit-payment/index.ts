import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";
import { getPaymentMethod, validateBhrtReceivingWallet, validatePaymentSenderWallet, validateTxHash } from "../_shared/payment-methods.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TURNSTILE_TIMEOUT_MS = 8_000;

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST method required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    const expectedHostname = Deno.env.get("TURNSTILE_HOSTNAME") || "bharatcoin.online";
    if (!url || !serviceKey || !turnstileSecret) return json({ error: "Server configuration missing" }, 500);

    const body = await req.json();
    if (typeof body.network !== "string" || typeof body.asset !== "string") {
      return json({ error: "Payment network and asset are required" }, 400);
    }
    const network = body.network.trim().toUpperCase();
    const asset = body.asset.trim().toUpperCase();
    try { getPaymentMethod(network, asset); }
    catch { return json({ error: "Unsupported payment method" }, 400); }

    const sender = typeof body.payment_sender_wallet === "string"
      ? body.payment_sender_wallet.trim()
      : (typeof body.buyer_wallet === "string" ? body.buyer_wallet.trim() : "");
    const txHash = typeof body.tx_hash === "string" ? body.tx_hash.trim() : "";
    if (!validatePaymentSenderWallet(network, sender) || !validateTxHash(network, txHash)) {
      return json({ error: "Invalid sender wallet or transaction hash" }, 400);
    }
    if (body.bhrt_receiving_wallet !== undefined && !validateBhrtReceivingWallet(body.bhrt_receiving_wallet)) {
      return json({ error: "Invalid BHRT receiving wallet" }, 400);
    }
    if (!UUID.test(String(body.order_id || ""))) return json({ error: "Invalid order ID" }, 400);
    if (typeof body.turnstile_token !== "string" || !body.turnstile_token) {
      return json({ error: "CAPTCHA verification required" }, 400);
    }

    const challenge = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: turnstileSecret, response: body.turnstile_token }),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    if (!challenge.ok) return json({ error: "CAPTCHA service unavailable" }, 502);
    const captcha = await challenge.json();
    if (!captcha.success || captcha.hostname !== expectedHostname) {
      return json({ error: "CAPTCHA verification failed" }, 403);
    }

    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    if (body.bhrt_receiving_wallet !== undefined) {
      const { error: orderLookupError } = await db.rpc("get_bhrt_order_status", {
        p_order_id: body.order_id,
        p_bhrt_receiving_wallet: body.bhrt_receiving_wallet.trim(),
      });
      if (orderLookupError) {
        return json({ error: "Order and BHRT receiving wallet do not match" }, 400);
      }
    }
    const { data, error } = await db.rpc("submit_bhrt_multichain_payment", {
      p_order_id: body.order_id,
      p_network: network,
      p_asset: asset,
      p_payment_sender_wallet: sender,
      p_tx_hash: txHash.toLowerCase(),
    });
    if (error) {
      const duplicate = error.code === "23505";
      console.error("Payment submission RPC failed", error.code);
      return json({ error: duplicate ? "This transaction has already been submitted" : "Unable to submit payment for this order" }, duplicate ? 409 : 400);
    }
    return json({ success: true, ...data }, 201);
  } catch (error) {
    console.error("Payment request failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Invalid request or server error" }, 400);
  }
});
