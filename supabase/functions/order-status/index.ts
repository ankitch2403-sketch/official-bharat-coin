import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, isWallet, json as jsonResponse } from "../_shared/http.ts";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  try {
    const body = await req.json();
    const orderId = String(body.order_id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)
        || !isWallet(body.bhrt_receiving_wallet)) return json({ error: "Invalid order ID or BHRT receiving wallet" }, 400);
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceKey) return json({ error: "Server configuration error" }, 500);
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("get_bhrt_order_status", {
      p_order_id: orderId,
      p_bhrt_receiving_wallet: body.bhrt_receiving_wallet,
    });
    if (error || !data) return json({ error: "Order was not found" }, 404);
    return json({ success: true, ...data });
  } catch {
    return json({ error: "Invalid status request" }, 400);
  }
});
