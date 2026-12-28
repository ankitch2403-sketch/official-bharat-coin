import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";
import { calculateBhrtQuote, quantityForUsdtAmount } from "../_shared/workflow-rules.mjs";
import { validateBhrtReceivingWallet, validatePaymentSenderWallet, getPaymentMethod } from "../_shared/payment-methods.mjs";
import { getTrustedUsdtPerAssetRate } from "../_shared/exchange-rates.mjs";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    if (!url || !serviceKey || !turnstileSecret) return json({ error: "Server configuration error" }, 500);
    const body = await req.json();
    let quantity = typeof body.bhrt_quantity === "string" ? body.bhrt_quantity : "";
    if (body.input_mode === "usdt") {
      if (typeof body.usdt_amount !== "string") return json({ error: "USDT budget must be a decimal string" }, 400);
      try { quantity = quantityForUsdtAmount(body.usdt_amount).quantity; }
      catch (error) { return json({ error: error instanceof Error ? error.message : "Invalid USDT amount" }, 400); }
    } else if (typeof body.bhrt_quantity !== "string") {
      return json({ error: "BHRT quantity must be a decimal string" }, 400);
    }
    const network = String(body.network || "BSC").toUpperCase();
    const asset = String(body.asset || "USDT").toUpperCase();
    try { getPaymentMethod(network, asset); }
    catch { return json({ error: "Unsupported payment method" }, 400); }
    const bhrtReceivingWallet = body.bhrt_receiving_wallet || body.buyer_wallet;
    const paymentSenderWallet = body.payment_sender_wallet || body.buyer_wallet;
    if (!validateBhrtReceivingWallet(bhrtReceivingWallet)) return json({ error: "Invalid BNB Smart Chain BHRT receiving wallet" }, 400);
    if (!validatePaymentSenderWallet(network, paymentSenderWallet)) return json({ error: "Invalid payment sender wallet for selected network" }, 400);
    try {
      const quote = calculateBhrtQuote(quantity);
      if (quote.paymentRaw <= 0n) return json({ error: "USDT payment amount is below one raw unit" }, 400);
    }
    let trustedRate;
    try {
      trustedRate = await getTrustedUsdtPerAssetRate({
        network,
        asset,
        apiUrl: Deno.env.get("COINGECKO_API_URL") || "https://api.coingecko.com/api/v3/simple/price",
        apiKey: Deno.env.get("COINGECKO_API_KEY") || "",
      });
    } catch {
      return json({ error: "A fresh server exchange rate is unavailable. No order was created." }, 503);
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : "Invalid BHRT quantity" }, 400);
    }
    if (typeof body.captcha_token !== "string" || !body.captcha_token) return json({ error: "CAPTCHA verification required" }, 400);
    const captchaResponse = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: turnstileSecret, response: body.captcha_token }),
    });
    if (!captchaResponse.ok) return json({ error: "CAPTCHA service unavailable" }, 502);
    const captcha = await captchaResponse.json();
    if (!captcha.success || captcha.hostname !== "bharatcoin.online") return json({ error: "CAPTCHA verification failed" }, 403);
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("create_bhrt_multichain_order_checkout", {
      p_bhrt_receiving_wallet: bhrtReceivingWallet,
      p_payment_sender_wallet: paymentSenderWallet,
      p_bhrt_quantity: quantity,
      p_network: network,
      p_asset: asset,
      p_asset_to_usdt_rate: trustedRate.rate,
    });
    if (error) {
      console.error("Order creation RPC failed", error.code);
      return json({ error: "Unable to create order. The selected payment method may be disabled." }, 409);
    }
    return json({ success: true, ...data, exchange_rate: { usdt_per_asset: trustedRate.rate, updated_at: trustedRate.updatedAt, provider: trustedRate.provider } });
  } catch (error) {
    console.error("Order request failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Invalid request" }, 400);
  }
});
