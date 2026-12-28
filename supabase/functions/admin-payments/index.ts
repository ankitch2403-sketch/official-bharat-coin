import { createAdminRpcClient, requireAdmin } from "../_shared/admin.ts";
import { checkOrigin, corsHeaders, isTxHash, json as jsonResponse } from "../_shared/http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
      if (!UUID.test(String(body.payment_id || ""))) return json({ error: "Invalid payment ID" }, 400);
      const note = typeof body.note === "string" ? body.note.trim() : null;
      if (note && note.length > 500) return json({ error: "Review note is too long (max 500 characters)" }, 400);
      if (action === "reject" && !note) return json({ error: "A rejection note is required" }, 400);
      const { data, error } = await db.rpc("admin_review_bhrt_multichain_payment", {
        p_payment_id: body.payment_id,
        p_decision: action === "approve" ? "approved" : "rejected",
        p_note: note,
      });
      if (error) {
        console.error("Admin review RPC failed", error.code);
        return json({ error: "Review could not be saved for the current payment state" }, 409);
      }
      return json({ success: true, result: data });
    }
    if (action === "record_delivery") {
      if (!UUID.test(String(body.delivery_id || ""))) return json({ error: "Invalid delivery ID" }, 400);
      if (!isTxHash(body.tx_hash)) return json({ error: "Invalid BSC delivery transaction hash" }, 400);
      const { data, error } = await db.rpc("admin_record_bhrt_delivery", {
        p_delivery_id: body.delivery_id,
        p_tx_hash: body.tx_hash.toLowerCase(),
      });
      if (error) {
        console.error("Admin record delivery RPC failed", error.code);
        return json({ error: "Delivery could not be recorded for the current state" }, 409);
      }
      return json({ success: true, result: data });
    }
    return json({ error: "Unsupported admin action" }, 400);
  } catch (error) {
    console.error("Admin operation failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "Admin operation failed" }, 500);
  }
});
