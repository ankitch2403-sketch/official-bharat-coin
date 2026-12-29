# BHRT Presale — Final Deployment Checklist

**Project:** `bhrt-presale` (`rqwwuigcxyrmxuepgxgy`)  
**Branch:** `main`  
**Pending migration:** `supabase/migrations/20261228000300_bhrt_launch_hardening.sql`  
**Current state:** All 6 payment methods `enabled = false`; frontend `paymentsEnabled: false`.  
**CLI note:** Verified against Supabase CLI `3.8.0` (`--remote` replaces deprecated `--linked` / `--project-ref`).

---

## 1. Pre-Deployment Backup (Store Outside Git Repo)
Take both schema and data backups to an encrypted/private path **outside** `/workspaces/official-bharat-coin` (never inside the repo tree):
```bash
# Schema-only backup
npx --no-install supabase db dump --remote -f ~/bhrt-backups/schema-before-20261228000300.sql

# Data-only backup (contains sensitive auth/key rows — protect permissions)
chmod 700 ~/bhrt-backups
npx --no-install supabase db dump --remote --data-only -f ~/bhrt-backups/data-before-20261228000300.sql
chmod 600 ~/bhrt-backups/*.sql
```
- [ ] Confirm both backup files are non-empty and stored securely outside the repository.
- [ ] Confirm `npx --no-install supabase migration list --remote` shows **only** `20261228000300` pending.
- [ ] Confirm `npx --no-install supabase db push --remote --dry-run` lists only `20261228000300_bhrt_launch_hardening.sql`.

---

## 2. Migration Application
Apply the single pending hardening migration (all 6 payment methods remain disabled; historical data untouched):
```bash
npx --no-install supabase db push --remote
```
- [ ] Confirm migration exits cleanly with no errors.
- [ ] Confirm `supabase migration list --remote` shows all 5 migrations synced (`20261219143000`, `20261227000100`, `20261228000100`, `20261228000200`, `20261228000300`).

---

## 3. Post-Migration SQL Verification (Read-Only)
```bash
npx --no-install supabase db query --remote --read-only "
SELECT
  (SELECT count(*) FROM public.payment_network_config WHERE enabled = true) AS enabled_methods,
  has_function_privilege('authenticated', 'public.admin_get_bhrt_delivery_context(uuid)', 'EXECUTE') AS delivery_ctx_auth,
  has_function_privilege('service_role', 'public.admin_get_bhrt_delivery_context(uuid)', 'EXECUTE') AS delivery_ctx_svc,
  has_function_privilege('anon', 'public.admin_get_bhrt_delivery_context(uuid)', 'EXECUTE') AS delivery_ctx_anon,
  (position('bhrt_amount_raw::text' in pg_get_functiondef('public.admin_get_bhrt_delivery_context(uuid)'::regprocedure)) > 0) AS delivery_ctx_casts_raw_text,
  (position('v_config.enabled' in pg_get_functiondef('public.admin_review_bhrt_multichain_payment(uuid,text,text)'::regprocedure)) > 0) AS admin_review_checks_enabled,
  (position('p_confirmations < v_config.min_confirmations' in pg_get_functiondef('public.reject_bhrt_multichain_payment_attestation(text,uuid,uuid,text,bigint,text,text,text,integer,text,integer,text,bigint,bigint,text)'::regprocedure)) > 0) AS reject_checks_min_confs,
  (position('p_tx_hash IS NULL' in pg_get_functiondef('public.admin_record_bhrt_delivery(uuid,text)'::regprocedure)) > 0) AS record_delivery_null_safe,
  (SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name IN ('admin_reviews','bhrt_allocations','crypto_payments','payment_network_config','purchase_orders','token_deliveries') AND grantee IN ('anon','authenticated','service_role')) AS direct_table_grants,
  (SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema = 'bhrt_private' AND grantee IN ('anon','authenticated','service_role')) AS private_table_grants;
"
```
Expected results:
- [ ] `enabled_methods = 0`
- [ ] `delivery_ctx_auth = true`, `delivery_ctx_svc = false`, `delivery_ctx_anon = false`
- [ ] `delivery_ctx_casts_raw_text = true`
- [ ] `admin_review_checks_enabled = true`
- [ ] `reject_checks_min_confs = true`
- [ ] `record_delivery_null_safe = true`
- [ ] `direct_table_grants = 0`, `private_table_grants = 0`

---

## 4. Edge Function Deployment
Deploy the modified Edge Functions (or all 7 to keep shared `_shared/chain-verifiers.mjs` and `_shared/exchange-rates.mjs` completely aligned across functions). Add `--use-api` if Docker is not available locally:
```bash
npx --no-install supabase functions deploy \
  payment-methods create-order submit-payment verify-payment order-status admin-payments verify-delivery \
  --no-verify-jwt --remote
```
- [ ] Confirm all 7 functions show `status: ACTIVE` and `verify_jwt: false` via `npx --no-install supabase functions list --remote`.
- [ ] Confirm no function errors in Supabase Edge Function logs immediately after deploy.

---

## 5. Frontend Deployment (Keep `paymentsEnabled: false`)
- [ ] Verify [app-config.js](app-config.js) still has `paymentsEnabled: false` before publishing.
- [ ] Deploy static site files (`index.html`, `style.css`, `script.js`, `app-config.js`, `transparency.html`, `legal.html`, `presale-admin/index.html`, `bhrt_logo_final.svg`, `logo.png`, `Bharat_Coin_Whitepaper_v1.0.pdf`, `CNAME`) via your GitHub Pages / hosting pipeline **only after** approved Git commit & push.
- [ ] Verify live `https://bharatcoin.online` renders with all 6 payment options disabled, Turnstile site key present, and zero console errors.
- [ ] Verify `https://bharatcoin.online/presale-admin/` loads, logs in with admin credentials only, and displays all 6 methods as `NO (disabled)`.

---

## 6. Supabase Security Settings & Secrets
- [ ] Enable **Leaked Password Protection** in Supabase Auth Dashboard (`auth_leaked_password_protection` warning).
- [ ] Decide & configure optional Edge Function secrets privately (do **not** commit or echo values):
  - `COINGECKO_API_KEY` (recommended before enabling native BNB/TRX/ETH/BTC to avoid HTTP 429 rate limits).
  - `COINGECKO_API_URL` (only if using Pro CoinGecko endpoint `https://pro-api.coingecko.com/api/v3/simple/price`).
  - `TURNSTILE_HOSTNAME` (optional; defaults to `bharatcoin.online` in code).
- [ ] Privately confirm `BHRT_DELIVERY_HMAC_KEY` + `BHRT_DELIVERY_HMAC_KEY_ID` match the active row in `bhrt_private.delivery_attestation_keys`.
- [ ] Privately confirm `BHRT_TREASURY_ADDRESS`, RPC URLs (`BSC_RPC_URL`, `ETHEREUM_RPC_URL`, `TRON_API_URL`, `TRON_API_KEY`, `BITCOIN_API_URL`), and `BSC_DELIVERY_MIN_CONFIRMATIONS >= 12` are valid and funded with quota.
- [ ] Optional cleanup (non-blocking): remove legacy duplicate RLS policy `"Admin can view crypto payments"` on `public.crypto_payments` and wrap `auth.uid()` in `(select auth.uid())` inside RLS policies if desired later.
- [ ] Move existing local production data dumps (`supabase/inspection/production-data-*.sql`, `before-*.sql`) out of the repo working tree; rotate `BHRT_DELIVERY_HMAC_KEY` if any dump was ever synced or shared.

---

## 7. Rollback Considerations
Because `20261228000300_bhrt_launch_hardening.sql` only replaces 4 functions and updates grants (no table/column drops, no data mutations, runs inside a single `BEGIN ... COMMIT` transaction):
- **Immediate kill switch:** Keep or immediately set `UPDATE public.payment_network_config SET enabled = false;` and `paymentsEnabled: false` in `app-config.js` — halts all new quotes, submissions, and approvals immediately.
- **Database rollback:** If any function issue appears after deployment, redeploy the previous function definitions from the pre-deployment schema backup (`~/bhrt-backups/schema-before-20261228000300.sql`) via a reviewed forward migration (do **not** run destructive resets on production).
- **Edge Function rollback:** Re-deploy the previous Git commit's Edge Function source (`git checkout <prev-commit> -- supabase/functions/...` in a separate clean directory or worktree) with `--no-verify-jwt --remote`.
- **Note on `admin_get_bhrt_delivery_context`:** Do **not** roll back `bhrt_amount_raw::text` or the `authenticated` grant — reverting either breaks `verify-delivery`.

---

## 8. Post-Deployment Smoke Tests (No Live Funds Required First)
- [ ] `POST /functions/v1/payment-methods` with `Origin: https://bharatcoin.online` → HTTP `200`, returns 6 methods, all `enabled: false`.
- [ ] `POST /functions/v1/payment-methods` with disallowed `Origin` → HTTP `403`.
- [ ] `POST /functions/v1/admin-payments` without JWT or with non-admin JWT → HTTP `401` / `403`.
- [ ] Admin dashboard login (`presale-admin/index.html`) → loads `payment_methods` (6 disabled), `payments`, `deliveries` without 403/500 errors.
- [ ] `POST /functions/v1/verify-delivery` with admin JWT and a random nonexistent UUID → HTTP `404` (`Delivery not found`), proving `authenticated` JWT reaches `admin_get_bhrt_delivery_context` properly (not permission denied!).
- [ ] **Only after policy/whitepaper/legal sign-off:** enable **one** method at a time, perform a controlled small-value live payment test + independent verification + admin approval + BSC BHRT delivery verification (`verify-delivery` returns `delivered`), then disable/repeat per method before setting `paymentsEnabled: true` in `app-config.js`.
