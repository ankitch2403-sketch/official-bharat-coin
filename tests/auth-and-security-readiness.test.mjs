import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { ALLOWED_BROWSER_ORIGINS, assertAdmin, corsOrigin } from "../supabase/functions/_shared/workflow-rules.mjs";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("CORS origin allowlist matches CNAME and rejects localhost:3000", () => {
  const cname = read("CNAME").trim();
  const expectedProdOrigin = `https://${cname}`;
  assert.ok(ALLOWED_BROWSER_ORIGINS.includes(expectedProdOrigin), `Expected ${expectedProdOrigin} in ALLOWED_BROWSER_ORIGINS`);
  assert.equal(corsOrigin(expectedProdOrigin), expectedProdOrigin);
  assert.equal(corsOrigin("http://localhost:3000"), null);
  assert.equal(corsOrigin("https://evil.example"), null);
});

test("assertAdmin strictly enforces exact admin user ID match", () => {
  const adminId = "c2f71401-e795-4a07-945e-61555b8b8ae3";
  assert.equal(assertAdmin(adminId, adminId), true);
  assert.throws(() => assertAdmin("", adminId), /Admin access denied/);
  assert.throws(() => assertAdmin(null, adminId), /Admin access denied/);
  assert.throws(() => assertAdmin("00000000-0000-4000-8000-000000000000", adminId), /Admin access denied/);
});

test("admin dashboard auth flow restricts access and exposes no password reset/signup open redirects", () => {
  const adminHtml = read("presale-admin/index.html");
  assert.match(adminHtml, /db\.auth\.signInWithPassword\(\{\s*email,\s*password\s*\}\)/);
  assert.match(adminHtml, /db\.auth\.onAuthStateChange\(/);
  assert.match(adminHtml, /user\.id\s*!==\s*ADMIN_UID/);
  assert.match(adminHtml, /await db\.auth\.signOut\(\)/);
  assert.match(adminHtml, /Authorization:\s*"Bearer "\s*\+\s*token/);
  assert.doesNotMatch(adminHtml, /signUp\(/);
  assert.doesNotMatch(adminHtml, /resetPasswordForEmail\(/);
  assert.doesNotMatch(adminHtml, /redirectTo\s*:/);
  assert.doesNotMatch(adminHtml, /service_role|sb_secret_/i);
  assert.doesNotMatch(adminHtml, /\.from\(/);
});

test("public frontend has no auth flows, no server secrets, and keeps payments disabled", () => {
  const appConfig = read("app-config.js");
  const scriptJs = read("script.js");
  const indexHtml = read("index.html");
  assert.match(appConfig, /paymentsEnabled:\s*false/);
  assert.doesNotMatch(appConfig, /service_role|sb_secret_/i);
  assert.doesNotMatch(scriptJs, /supabase\.auth|signInWithPassword|signUp\(|resetPasswordForEmail/);
  assert.doesNotMatch(indexHtml, /supabase\.auth|signInWithPassword|service_role|sb_secret_/i);
});

test("admin Edge Functions enforce checkOrigin and requireAdmin despite verify_jwt = false", () => {
  const configToml = read("supabase/config.toml");
  const adminHelper = read("supabase/functions/_shared/admin.ts");
  assert.match(adminHelper, /token === serviceKey/);
  assert.match(adminHelper, /authClient\.auth\.getUser\(token\)/);
  assert.match(adminHelper, /assertAdmin\(data\.user\.id,\s*expectedAdminId\)/);

  for (const fn of ["admin-payments", "verify-payment", "verify-delivery"]) {
    assert.match(configToml, new RegExp(`\\[functions\\.${fn}\\]\\s*verify_jwt\\s*=\\s*false`));
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /checkOrigin\(req\)/, `${fn} must check Origin`);
    assert.match(src, /requireAdmin\(req\)/, `${fn} must call requireAdmin`);
    assert.match(src, /Admin access denied/, `${fn} must map non-admin to 403`);
  }
});

test("public Edge Functions enforce checkOrigin and Turnstile hostname pinning where required", () => {
  for (const fn of ["payment-methods", "order-status", "create-order", "submit-payment"]) {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /checkOrigin\(req\)/, `${fn} must check Origin`);
  }
  for (const fn of ["create-order", "submit-payment"]) {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /Deno\.env\.get\("TURNSTILE_HOSTNAME"\)\s*\|\|\s*"bharatcoin\.online"/);
    assert.match(src, /captcha\.hostname !== expectedHostname/);
  }
});
