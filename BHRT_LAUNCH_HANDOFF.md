# BHRT Launch Handoff

**Last updated:** 2026-12-28  
**Branch:** `main`  
**Previous commits:** `d53a542` → `c8d2adc` → `28996ad`  
**Production Supabase project ref:** `rqwwuigcxyrmxuepgxgy` (`bhrt-presale`)  
**Payment methods enabled:** **NONE (all 6 disabled)**

## 1. Completed & Verified Work
- **All 6 payment methods implemented** (independent chain verifiers, exact raw integer arithmetic, replay protection, confirmation/finality checks, underpaid/overpaid/exact/rejected classification, HMAC-signed attestations, admin approval, BSC BHRT delivery):
  1. `BSC:USDT` (BEP-20, 18 dec, 15 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`, contract `0x55d398326f99059fF775485246999027B3197955`
  2. `BSC:BNB` (native, 18 dec, 15 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`
  3. `TRON:USDT` (TRC-20, 6 dec, 20 confs) — `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW`, contract `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`
  4. `TRON:TRX` (native, 6 dec, 20 confs) — `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW`
  5. `ETHEREUM:ETH` (native, 18 dec, 12 confs) — `0xA840bcA1db5338e4570B31353A1B0f2bD221531A`
  6. `BITCOIN:BTC` (mainnet, 8 dec, 3 confs) — `bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt`
- **Critical SQL bug fixed**: `bhrt_private.verify_payment_attestation_mac` and `bhrt_private.verify_delivery_attestation_mac` called non-existent `extensions.decode()` (fixed to `pg_catalog.decode()` in `20261228000200_bhrt_multichain_fixes.sql`).
- **Multichain delivery fixed**: `finalize_bhrt_delivery_attestation` accepts all 6 payment methods and delivers BHRT strictly to `COALESCE(bhrt_receiving_wallet, buyer_wallet)` on BSC.
- **Website & trust pages complete**: `index.html`, `transparency.html` (human + JSON-LD + machine-readable JSON), `legal.html` (Privacy, Terms, Risk Disclosures), `script.js` (live quote preview, countdown, status tracking, zero third-party QR server), `presale-admin/index.html` (uses Edge Functions, zero direct revoked table reads).
- **Automated CI added**: `.github/workflows/ci.yml` runs unit tests, `node --check script.js`, `deno check` on all 7 Edge Functions, and `tests/staging-pg-integration.mjs` on PostgreSQL 16.

## 2. Verified On-Chain Facts (Read-Only, 2026-12-28)
- BHRT Contract: `0x8e5d54b988062f962bb6e353044df73c91cb088f` (BSC Chain ID `56`, `Bharat Coin`, `BHRT`, `18` decimals, `totalSupply = 1,000,000,000 BHRT`)
- On-chain `owner()`: `0x2901fb75268dc9679a6f32c9f3281561a1dce171` (**not renounced**)
- Presale allocation cap: `400,000,000 BHRT` including bonuses (price `0.27778 USDT / 1,000 BHRT`, strict `>50` = 5%, `>100` = 10%)
- All 4 native CoinGecko live rates verified fresh (`BNB`, `TRX`, `ETH`, `BTC`)
- All 6 treasury addresses/contracts verified read-only (TRON treasury `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW` valid Base58Check, not yet initialized on-chain)

## 3. Exact Verification Commands & Results
- `node --test tests/*.test.mjs supabase/functions/_shared/tests/*.test.mjs && node --check script.js`
- `deno check --no-config --node-modules-dir=none supabase/functions/{create-order,submit-payment,verify-payment,payment-methods,order-status,admin-payments,verify-delivery}/index.ts`
- `node tests/staging-pg-integration.mjs` (isolated PostgreSQL 16.16 — all 5 migrations, RLS/grants, all 6 lifecycles + exceptions)

## 4. Exact Remaining Blockers (Why Production Was NOT Touched)
1. **No Supabase authentication token in this container**: `supabase projects list` returned `AccessTokenRequiredError`. Cannot inspect production migration history, take a production backup, push migrations, set secrets, or deploy Edge Functions from here.
2. **Production secrets not provisioned** (names only — never commit values):
   `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_USER_ID`, `TURNSTILE_SECRET_KEY`, `TURNSTILE_HOSTNAME`, `BHRT_DELIVERY_HMAC_KEY_ID`, `BHRT_DELIVERY_HMAC_KEY`, `BHRT_TREASURY_ADDRESS`, `BSC_DELIVERY_MIN_CONFIRMATIONS`, `BSC_RPC_URL`, `ETHEREUM_RPC_URL`, `TRON_API_URL`, `TRON_API_KEY`, `BITCOIN_API_URL`, `COINGECKO_API_URL`, `COINGECKO_API_KEY`.
3. **Browser Turnstile site key**: `turnstileSiteKey` in `app-config.js` is still empty (`paymentsEnabled: false`).
4. **Live small-value transactions**: None have been sent. Requires explicit owner approval per method.

## 5. Exact Next Commands After `supabase login`
```bash
# 1. Authenticate & inspect actual production migration history (read-only)
npx supabase login
npx supabase migration list --linked

# 2. Back up production database BEFORE applying anything
npx supabase db dump --linked -f backup-before-multichain.sql

# 3. Apply genuinely pending migrations (all 6 methods stay disabled)
npx supabase db push --linked

# 4. Provision secrets via Supabase CLI (enter real values privately)
npx supabase secrets set \
  ADMIN_USER_ID=... \
  TURNSTILE_SECRET_KEY=... \
  BHRT_DELIVERY_HMAC_KEY_ID=... \
  BHRT_DELIVERY_HMAC_KEY=... \
  BHRT_TREASURY_ADDRESS=... \
  BSC_RPC_URL=... \
  ETHEREUM_RPC_URL=... \
  TRON_API_URL=... \
  TRON_API_KEY=... \
  BITCOIN_API_URL=... \
  COINGECKO_API_KEY=...
# Insert matching 32-byte key into bhrt_private.delivery_attestation_keys via secure DB session.

# 5. Deploy all 7 Edge Functions
npx supabase functions deploy payment-methods create-order submit-payment verify-payment order-status admin-payments verify-delivery --no-verify-jwt

# 6. Verify admin dashboard + read-only checks, then enable ONE method at a time
#    for controlled small-value live tests + BSC BHRT delivery verification
#    before setting paymentsEnabled: true in app-config.js.
```
