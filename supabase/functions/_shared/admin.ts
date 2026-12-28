import { createClient } from "npm:@supabase/supabase-js@2";
import { bearer } from "./http.ts";
import { assertAdmin } from "./workflow-rules.mjs";

export async function requireAdmin(req: Request) {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const expectedAdminId = Deno.env.get("ADMIN_USER_ID");
  const token = bearer(req);
  if (!url || !serviceKey || !expectedAdminId || !token || token === serviceKey) {
    return { error: "Admin authentication required" } as const;
  }
  const authClient = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) return { error: "Invalid login session" } as const;
  try { assertAdmin(data.user.id, expectedAdminId); }
  catch { return { error: "Admin access denied" } as const; }
  return { user: data.user, token, url, serviceKey } as const;
}

export function createAdminRpcClient(url: string, serviceKey: string, token: string) {
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}
