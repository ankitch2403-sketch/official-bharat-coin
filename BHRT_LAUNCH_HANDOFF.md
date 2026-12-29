# BHRT Launch Handoff

**Last updated:** 2026-12-28  
**Branch:** `main`  
**HEAD commit:** `8a31484` (plus uncommitted local hardening edits — not committed or pushed)  
**Production Supabase project ref:** `rqwwuigcxyrmxuepgxgy` (`bhrt-presale`)  
**Payment methods enabled:** **NONE (all 6 disabled in live production DB and `app-config.js`)**  
**Launch verdict:** **NO-GO** (pending migration `20261228000300`, Edge Function redeploy, dashboard/policy/legal items, and controlled small-value live tests)

## 1. Completed & Verified Work
- **All 6 payment methods implemented & verified in local tests + PostgreSQL 16 staging:**
  1. `BSC:USDT` (BEP-20, 18 dec, 15 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`, contract `0x55d398326f99059fF775485246999027B3197955`
  2. `BSC:BNB` (native, 18 dec, 15 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`
  3. `TRON:USDT` (TRC-20, 6 dec, 20 confs) — `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW`, contract `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`
  4. `TRON:TRX` (native, 6 dec, 20 confs) — `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW`
  5. `ETHEREUM:ETH` (native, 18 dec, 12 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`
  6. `BITCOIN:BTC` (mainnet, 8 dec, 3 confs) — `bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt`
- **Additional launch-hardening bugs found & fixed locally (2026-12-28):**
  1. **CRITICAL — `admin_get_bhrt_delivery_context(uuid)` JSON precision loss (`20261228000300_bhrt_launch_hardening.sql`):** previously returned raw `to_jsonb(v_allocation)`, serializing `bhrt_amount_raw` (`numeric(78,0)`) as a JSON number instead of a string. Any allocation >= ~0.01 BHRT loses precision / turns into scientific notation in JS and fails `parseIntegerTokenRaw()` in `verify-delivery`. Fixed with `bhrt_amount_raw::text` (plus `IF NOT FOUND` check on allocation) and aligned `GRANT EXECUTE ... TO authenticated` (revoked from `PUBLIC, anon, service_role`).
  2. **HIGH — `admin_review_bhrt_multichain_payment` (`20261228000300_bhrt_launch_hardening.sql`):** now blocks approving payments for disabled payment methods (`v_config.enabled IS DISTINCT FROM true`), verifies receiving/sender/buyer address consistency and `transfer_index >= 0`, guards against NULL `confirmations`, adds `'approved'` and `bhrt_allocations` existence check to the reject branch, and adds status predicates to reject `UPDATE`s.
  3. **HIGH — `reject_bhrt_multichain_payment_attestation` (`20261228000300_bhrt_launch_hardening.sql`):** now enforces `p_confirmations >= v_config.min_confirmations`, matches `p_reason_code` to `p_receipt_status` (`transaction_failed` ↔ `0`, others ↔ `1`), checks order/payment network+asset and receiving address snapshots, enforces network-specific `block_hash` format (`0x` required on EVM, disallowed on TRON/BTC), and validates `p_reason_code` applies to the payment network/asset kind.
  4. **MEDIUM — `admin_record_bhrt_delivery` (`20261228000300_bhrt_launch_hardening.sql`):** now null-safe on `p_tx_hash` and restricts `UPDATE` to `network = 'BSC'`.
  5. **Defense-in-depth in Edge Functions & verifiers:**
     - `supabase/functions/verify-delivery/index.ts`: asserts `delivery.network === "BSC"` and `typeof allocation.bhrt_amount_raw === "string"`.
     - `supabase/functions/verify-payment/index.ts`: verifies sender matches order, uses `Number.isInteger(receiptStatusNum)` (no `Number(null) === 0` coercion), checks `receipt_status` matches `reason`, and checks `result.confirmations >= Number(config.min_confirmations)`.
     - `supabase/functions/_shared/chain-verifiers.mjs`: EVM requires `transaction.hash` and checks `transaction.blockHash`/`blockNumber` match `receipt`; TRON fails closed if neither `tx.ret` nor `info.receipt.result` confirms `SUCCESS`; Bitcoin returns `pending("sender_data_unavailable")` if inputs lack `prevout` (non-coinbase) instead of falsely rejecting as `wrong_sender`.
     - `script.js`: resets Turnstile token/widget after failed `create-order` / `submit-payment` server requests.
- **Website & trust pages:** `index.html`, `transparency.html`, `legal.html`, `script.js`, `presale-admin/index.html` (`paymentsEnabled: false`, `turnstileSiteKey` set).

## 2. Live Read-Only Production Checks Verified (2026-12-28)
- **Migration history (`supabase migration list --linked`):** `20261219143000`, `20261227000100`, `20261228000100`, `20261228000200` are applied remotely. **Only `20261228000300` is pending.** (Note: local `supabase/inspection/production-schema-20261229.sql` is an older pre-multichain snapshot.)
- **Deployed Edge Functions (`supabase functions list`):** all 7 `ACTIVE`, `verify_jwt: false`: `admin-payments` (v6), `create-order` (v10), `order-status` (v1), `payment-methods` (v1), `submit-payment` (v13), `verify-delivery` (v6), `verify-payment` (v10).
- **MAC helpers & crypto primitives:** `pg_catalog.decode(text,text)` = `true`, `extensions.hmac(bytea,bytea,text)` = `true`. Both `bhrt_private.verify_payment_attestation_mac` and `bhrt_private.verify_delivery_attestation_mac` use `pg_catalog.decode` + `extensions.hmac` (NOT `extensions.decode`), `SECURITY DEFINER`, owned by `postgres`, locked down (`anon=false, authenticated=false, service_role=false`).
- **Table & key security:** `direct_table_grants = 0`, `private_table_grants = 0`, `active_hmac_keys_count = 1`, `purchase_orders.asset_to_usdt_rate` is `numeric(36,18)`.
- **Payment methods:** all 6 rows in `public.payment_network_config` are **`enabled = false`** with exact expected addresses, contracts, decimals, and confirmations.
- **Confirmed pending production drift fixed by local `20261228000300`:**
  - `admin_get_bhrt_delivery_context(uuid)`: `authenticated = false, service_role = true` AND `delivery_ctx_casts_raw_text = false`.
  - `admin_review_bhrt_multichain_payment`: `admin_review_checks_enabled = false`.
  - `reject_bhrt_multichain_payment_attestation`: `reject_checks_min_confs = false`.
  - `admin_record_bhrt_delivery`: `record_delivery_null_safe = false`.
- **Edge Function secret names present (no values/digests inspected):** `ADMIN_USER_ID`, `BHRT_DELIVERY_HMAC_KEY`, `BHRT_DELIVERY_HMAC_KEY_ID`, `BHRT_TREASURY_ADDRESS`, `BITCOIN_API_URL`, `BSC_DELIVERY_MIN_CONFIRMATIONS`, `BSC_RPC_URL`, `ETHEREUM_RPC_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_DB_URL`, `SUPABASE_JWKS`, `SUPABASE_PUBLISHABLE_KEYS`, `SUPABASE_SECRET_KEYS`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL`, `TRON_API_KEY`, `TRON_API_URL`, `TURNSTILE_SECRET_KEY` (plus legacy aliases `ETH_RPC_URL`, `TRONGRID_API_KEY`). **Not set:** `COINGECKO_API_KEY`, `COINGECKO_API_URL`, `TURNSTILE_HOSTNAME`.

## 3. Verification Commands & Exact Results (2026-12-28)
- `node --test tests/*.test.mjs supabase/functions/_shared/tests/*.test.mjs && node --check script.js` → **42/42 passed**
- `deno check --no-config --node-modules-dir=none supabase/functions/{create-order,submit-payment,verify-payment,payment-methods,order-status,admin-payments,verify-delivery}/index.ts` → **7/7 passed**
- `node tests/staging-pg-integration.mjs` → **9/9 passed** (PostgreSQL 16, all 5 migrations, all 6 payment lifecycles + regression checks)
- Git tracking check → no backup/data/secret files tracked; secret-pattern scan on tracked files returned 0 matches.

## 4. Exact Remaining Blockers
1. **Pending migration `20261228000300_bhrt_launch_hardening.sql` not yet applied to production** (fixes `admin_get_bhrt_delivery_context` grant + `bhrt_amount_raw::text` precision bug, disabled-method approval check, rejection finality check, and `admin_record_bhrt_delivery` null-safety).
2. **Local Edge Function & frontend hardening edits not yet deployed** (`verify-delivery`, `verify-payment`, `_shared/chain-verifiers.mjs`, `script.js`).
3. **Production secret gaps:** `COINGECKO_API_KEY` not set (unauthenticated CoinGecko rate limits risk HTTP 429s for native asset orders). `TURNSTILE_HOSTNAME` defaults to `bharatcoin.online` in code (consider setting explicitly).
4. **Supabase Auth & advisor items:**
   - Enable **Leaked Password Protection** in Supabase Auth Dashboard (`auth_leaked_password_protection` warning).
   - Optional cleanup: duplicate SELECT RLS policy on `crypto_payments` (`Admin can view crypto payments`) and `auth_rls_initplan` performance warnings (low impact while direct table grants are revoked).
5. **Local untracked backup/duplicate files:** `.gitignore` itself is currently untracked! `supabase/inspection/production-data-*.sql`, `supabase/inspection/production-schema-*.sql`, `supabase/migration-backups/`, `before-*.sql`, and `supabase/.temp/` are ignored by `.gitignore`, but `backup-before-update/`, `incoming-bhrt/`, and duplicate `(1)` files are untracked and not ignored. Move production data backups out of the repo tree and rotate `BHRT_DELIVERY_HMAC_KEY` if ever synced/shared.
6. **Policy, whitepaper & legal items:**
   - Define and publish the official **BHRT delivery timing / vesting policy**.
   - Reconcile `Bharat_Coin_Whitepaper_v1.0.pdf` claims ("Decentralized — No central authority", tokenomics percentages) with on-chain `owner()` (`0x2901fb75268dc9679a6f32c9f3281561a1dce171`, not renounced).
   - Obtain independent **Indian VDA / FIU-IND** legal/tax/regulatory review before enabling public sales.
7. **Live small-value transactions:** none sent; requires explicit owner approval per method.
8. **Not verified from here:** actual values/validity of Supabase Edge Function secrets (only names inspected), live RPC provider uptime/quotas, and matching of `BHRT_DELIVERY_HMAC_KEY` secret against the active key row in `bhrt_private.delivery_attestation_keys`.

## 5. Exact Deployment Commands (DO NOT execute until approved)
```bash
# 1. Back up production database BEFORE applying anything
npx supabase db dump --linked -f backup-before-20261228000300.sql

# 2. Apply pending migration 20261228000300_bhrt_launch_hardening.sql
npx supabase db push --linked

# 3. Optional: set CoinGecko key & explicit Turnstile hostname (enter values privately)
npx supabase secrets set COINGECKO_API_KEY=... TURNSTILE_HOSTNAME=bharatcoin.online

# 4. Redeploy updated Edge Functions
npx supabase functions deploy verify-delivery verify-payment --no-verify-jwt
# (or redeploy all 7):
# npx supabase functions deploy payment-methods create-order submit-payment verify-payment order-status admin-payments verify-delivery --no-verify-jwt

# 5. Re-run read-only verification queries (confirm delivery_ctx_casts_raw_text=true,
#    admin_get_bhrt_delivery_context authenticated=true/service_role=false,
#    and all 6 payment methods still enabled=false).

# 6. Enable ONE payment method at a time for controlled small-value live test +
#    BSC BHRT delivery verification before setting paymentsEnabled: true in app-config.js.
```
