import { corsOrigin } from "./workflow-rules.mjs";

const baseCorsHeaders = {
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

export function corsHeaders(req: Request) {
  const origin = corsOrigin(req.headers.get("Origin") || "");
  return { ...baseCorsHeaders, ...(origin ? { "Access-Control-Allow-Origin": origin } : {}) };
}

export function json(data: unknown, status = 200, req?: Request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...(req ? corsHeaders(req) : baseCorsHeaders), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function checkOrigin(req: Request) {
  return corsOrigin(req.headers.get("Origin") || "") !== null;
}

export function bearer(req: Request) {
  return (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
}

export function isWallet(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value);
}

export function isTxHash(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{64}$/.test(value);
}
