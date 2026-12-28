import { createClient } from "npm:@supabase/supabase-js@2";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return json({ error: "Server configuration error" }, 500);
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc("get_bhrt_public_payment_methods");
  if (error || !Array.isArray(data)) return json({ error: "Payment methods unavailable" }, 503);
  return json({ success: true, methods: data });
});
