import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, isWallet, json as jsonResponse } from "../_shared/http.ts";
import { calculateBhrtQuote } from "../_shared/workflow-rules.mjs";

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
    if (typeof body.bhrt_quantity !== "string") return json({ error: "BHRT quantity must be a decimal string" }, 400);
    const quantity = body.bhrt_quantity;
    if (body.network !== "BSC" || body.asset !== "USDT") return json({ error: "Only BSC USDT orders are supported" }, 400);
    if (!isWallet(body.buyer_wallet)) return json({ error: "Invalid BSC wallet address" }, 400);
    try {
      const quote = calculateBhrtQuote(quantity);
      if (quote.paymentRaw <= 0n) return json({ error: "USDT payment amount is below one raw unit" }, 400);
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
    const { data, error } = await db.rpc("create_bhrt_purchase_order_checkout", {
      p_buyer_wallet: body.buyer_wallet, p_bhrt_quantity: quantity,
    });
    if (error) {
      console.error("Order creation RPC failed", error.code);
      return json({ error: "Unable to create order. BSC USDT may be disabled." }, 409);
    }
    return json({ success: true, ...data });
  } catch (error) {
    console.error("Order request failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Invalid request" }, 400);
  }
});
