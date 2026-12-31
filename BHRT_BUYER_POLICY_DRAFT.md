# BHRT Presale — Buyer Policy (Approved Project Policy Draft)

**Status:** Project policy approved by owner (2026-12-31). **Independent Indian VDA / FIU-IND legal review remains mandatory before enabling public sales.**  
*Approved project policies describe operational intent and backend rules; they do not constitute legal clearance, regulatory approval, or guaranteed recovery of misdirected blockchain funds.*

---

## 1. Exact Payment, Allocation & Verification Rules
- Base price: **0.27778 USDT per 1,000 BHRT** (server-side exact integer arithmetic).
- Bonus tiers: **5%** strictly above 50 USDT; **10%** strictly above 100 USDT.
- Presale allocation cap: **400,000,000 BHRT** (40% of total supply, **including bonuses**). Unused presale allocation remains reserved in treasury.
- Remaining supply: **600,000,000 BHRT** (60% of total supply) remains **reserved in treasury** with no sub-allocation percentages assigned.
- Quote validity: **30 minutes** from order creation.
- Verification: Submitting a transaction hash never allocates tokens. Server-side verifiers independently validate chain ID/genesis, receipt status, canonical block hash, sender, recipient, token contract, exact raw integer amount, transfer index, and minimum confirmations before admin review.
- Delivery network: Always **BNB Smart Chain (BEP-20)** regardless of payment network.

## 2. Transfer Tax & Delivery Source Wallet
- The existing **0.5% transfer tax** (`buyTax = 25` + `sellTax = 25`, `taxEnabled = true`) remains **enabled** on transfers between non-exempt wallets. `disableTaxForever()` will **not** be called.
- Approved presale delivery source wallet: tax-exempt owner wallet **`0x2901fb75268dc9679a6f32c9f3281561a1dce171`**.
- The delivery verifier (`verify-delivery`) enforces a fail-closed on-chain tax-safety check and rejects delivery verification (HTTP `409`) if `taxEnabled` is `true` and neither sender nor recipient is tax-exempt.

## 3. Delivery Timing & Vesting
- **Delivery target:** Within **7 business days** after payment verification and admin approval (operational target, not an automatic smart-contract SLA).
- **Vesting:** **None (no vesting).** Immediate token delivery after admin approval, subject to the 7-business-day target.

## 4. Underpayments (Approved Policy)
- Underpaid transactions are flagged `underpaid` and never auto-allocated.
- **Policy:** The order is **held for buyer top-up** before approval/allocation. Exchange withdrawal fees and network fees are the buyer's responsibility when sending funds.

## 5. Overpayments (Approved Policy)
- Overpaid transactions are flagged `overpaid` and never auto-allocated.
- **Policy:** Handled via **manual admin review**. **No automatic extra BHRT** is allocated for excess amounts.

## 6. Wrong Network / Misdirected Transfers (Approved Policy)
- Sending funds on an unsupported network, using an unsupported token contract, or to the wrong address can cause permanent, irreversible loss.
- **Policy:** Recovery is **best-effort only** with **no guaranteed refund or recovery**. Any manual recovery attempt applies only if funds arrive in a project-controlled wallet and are technically recoverable.

## 7. Expired Quotes & Rejected Transactions
- Do not send funds after the 30-minute quote countdown expires. Late payments are not eligible for automatic allocation at the expired exchange rate and require manual review.
- Conclusive on-chain failures (`transaction_failed`, wrong sender/recipient/contract, missing/ambiguous transfer, zero/invalid amount) are rejected with no token allocation.

## 8. Legal & Regulatory Notice
- Independent **Indian VDA / FIU-IND** legal and regulatory review is **mandatory before public checkout is enabled**.
- Digital assets are volatile and may lose all value. Nothing in this policy constitutes financial, investment, legal, or tax advice.
