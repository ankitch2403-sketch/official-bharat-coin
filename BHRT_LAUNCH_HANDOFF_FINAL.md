# BHRT Final Launch Handoff Report

**Last updated:** 2026-12-31  
**Branch:** `main`  
**Payment state:** All 6 payment methods disabled; `paymentsEnabled: false` in `app-config.js`.  
**Launch verdict:** **NO-GO for public checkout** until independent Indian VDA / FIU-IND legal review, Dashboard security/treasury checks, `verify-delivery` redeploy, manual browser verification, and controlled single-method live tests are completed.

---

## 1. Approved Project Policies (Implemented Across Docs & Site)

- **Transfer tax:** Keep existing **0.5%** transfer tax enabled (`buyTax = 25`, `sellTax = 25`, `taxEnabled = true`). `disableTaxForever()` will **not** be called.
- **Delivery source wallet:** Tax-exempt owner wallet `0x2901fb75268dc9679a6f32c9f3281561a1dce171` (verified `isTaxExempt = true`).
- **Token allocation:** Up to **400,000,000 BHRT** presale cap (incl. bonuses; unused portion remains in treasury). Remaining **600,000,000 BHRT** reserved in treasury (no sub-allocation percentages assigned).
- **Delivery target & vesting:** **Within 7 business days** after payment verification and admin approval (target, not an automatic SLA); **no vesting**.
- **Underpayment / Overpayment:** Underpayments **held for buyer top-up**; overpayments go to **manual admin review** with **no automatic extra BHRT**.
- **Wrong-network recovery:** **Best-effort only**; **no guaranteed refund**.
- **Legal review:** Independent **Indian VDA / FIU-IND** legal and regulatory review remains **mandatory before public sales**.

---

## 2. Actual Test Results (2026-12-31)

| Suite | Command | Result |
|---|---|---|
| JS unit, verifier, tax, rate, auth & lifecycle | `node --test tests/*.test.mjs supabase/functions/_shared/tests/*.test.mjs && node --check script.js` | **PASS — 61/61** (1.76 s) |
| Deno Edge Function type checks | `deno check --no-config --node-modules-dir=none supabase/functions/{create-order,submit-payment,verify-payment,payment-methods,order-status,admin-payments,verify-delivery}/index.ts` | **PASS — 7/7** |
| PostgreSQL 16 staging integration (all 5 migrations + 6 lifecycles + regressions) | `node tests/staging-pg-integration.mjs` | **PASS — 9/9** |
| Local static link, CSS & JSON checks | All local `href`/`src`, `style.css?v=3`, JSON-LD, `#transparencyJson`, `paymentsEnabled: false` | **PASS** |

---

## 3. Gated Production & Manual Actions

1. **Deploy updated Edge Function (only `verify-delivery` changed):**
   ```bash
   npx --no-install supabase functions deploy verify-delivery --no-verify-jwt --remote
   npx --no-install supabase functions list --remote
   ```
2. **Privately verify `BHRT_TREASURY_ADDRESS` secret in Supabase Dashboard:**
   - Dashboard → Project Settings / Edge Functions → Secrets → confirm `BHRT_TREASURY_ADDRESS` equals `0x2901fb75268dc9679a6f32c9f3281561a1dce171` (do **not** use `0xA840bcA1db5338e4570B31353A1B0f2bD221531A` while `taxEnabled = true`).
3. **Supabase Dashboard → Authentication:**
   - Confirm `auth.site_url` is `https://bharatcoin.online`.
   - Review Redirect URL allowlist (remove unintended wildcards/localhost).
   - Enable **Leaked Password Protection**.
   - Confirm public email signups are disabled if only the admin uses Auth.
4. **Manual browser checklist (on live `https://bharatcoin.online` and `/presale-admin/`):**
   - Desktop/mobile layout, zero console errors, `style.css?v=3` loaded.
   - All 6 payment options disabled; bonus preview matches 0% / 5% (`>50 USDT`) / 10% (`>100 USDT`).
   - Contract copy toast, Turnstile widget render, and all links (`transparency.html`, `legal.html`, `Bharat_Coin_Whitepaper_v1.1_DRAFT.pdf`, BscScan, Telegram, X).
   - `/presale-admin/` rejects non-admin, logs in admin, shows 6 disabled methods.
5. **Independent Indian VDA / FIU-IND legal review** before enabling public sales.
6. **Controlled live test** (one payment method at a time with small value + `verify-payment` + admin approval + BSC delivery + `verify-delivery`) **only after** legal review and owner approval.
