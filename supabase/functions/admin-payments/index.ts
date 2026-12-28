import { createAdminRpcClient, requireAdmin } from "../_shared/admin.ts";
import { checkOrigin, corsHeaders, json as jsonResponse } from "../_shared/http.ts";

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => jsonResponse(data, status, req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  if (!checkOrigin(req)) return json({ error: "Origin not allowed" }, 403);
  const auth = await requireAdmin(req);
  if ("error" in auth) return json({ error: auth.error }, auth.error === "Admin access denied" ? 403 : 401);
  try {
    const body = await req.json();
    const action = String(body.action || "");
    const db = createAdminRpcClient(auth.url, auth.serviceKey, auth.token);
    if (action === "list") {
      const { data, error } = await db.rpc("admin_get_presale_dashboard");
      if (error) throw error;
      return json({ success: true, dashboard: data });
    }
    if (action === "approve" || action === "reject") {
      const { data, error } = await db.rpc("admin_review_bhrt_multichain_payment", {
        p_payment_id: body.payment_id,
        p_decision: action === "approve" ? "approved" : "rejected",
        p_note: body.note || null,
      });
      if (error) return json({ error: error.message || "Review could not be saved" }, 409);
      return json({ success: true, result: data });
    }
    if (action === "record_delivery") {
      const { data, error } = await db.rpc("admin_record_bhrt_delivery", {
        p_delivery_id: body.delivery_id,
        p_tx_hash: body.tx_hash,
      });
      if (error) return json({ error: error.message || "Delivery could not be recorded" }, 409);
      return json({ success: true, result: data });
    }
    return json({ error: "Unsupported admin action" }, 400);
  } catch (error) {
    console.error("Admin operation failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Admin operation failed" }, 500);
  }
});
