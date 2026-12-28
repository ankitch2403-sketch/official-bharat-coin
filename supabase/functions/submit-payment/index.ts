import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";
import { getPaymentMethod, validatePaymentSenderWallet, validateTxHash } from "../_shared/payment-methods.mjs";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST method required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    if (!url || !serviceKey || !turnstileSecret) return json({ error: "Server configuration missing" }, 500);
    const body = await req.json();
    const network = String(body.network || "").toUpperCase();
    const asset = String(body.asset || "").toUpperCase();
    try { getPaymentMethod(network, asset); }
    catch { return json({ error: "Unsupported payment method" }, 400); }
    const sender = body.payment_sender_wallet || body.buyer_wallet;
    if (!validatePaymentSenderWallet(network, sender) || !validateTxHash(network, body.tx_hash)) return json({ error: "Invalid sender wallet or transaction hash" }, 400);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(body.order_id || ""))) return json({ error: "Invalid order ID" }, 400);
    if (typeof body.turnstile_token !== "string" || !body.turnstile_token) return json({ error: "CAPTCHA verification required" }, 400);
    const challenge = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: turnstileSecret, response: body.turnstile_token }),
    });
    if (!challenge.ok) return json({ error: "CAPTCHA service unavailable" }, 502);
    const captcha = await challenge.json();
    if (!captcha.success || captcha.hostname !== "bharatcoin.online") return json({ error: "CAPTCHA verification failed" }, 403);
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("submit_bhrt_multichain_payment", {
      p_order_id: body.order_id,
      p_network: network,
      p_asset: asset,
      p_payment_sender_wallet: sender,
      p_tx_hash: body.tx_hash.toLowerCase(),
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
