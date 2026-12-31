# Bharat Coin (BHRT) — Whitepaper v1.1 (DRAFT)

**Status:** DRAFT — Pending owner review, itemized smart-contract permission verification, and independent legal review before replacing v1.0.  
**Website:** https://bharatcoin.online  
**Email:** info@bharatcoin.online  
**Telegram:** https://t.me/BharatCoin_official  
**X (Twitter):** https://x.com/CoinBharat7234  
**Original document preserved:** `Bharat_Coin_Whitepaper_v1.0.pdf`

---

## 1. Introduction

Bharat Coin (BHRT) is a BEP-20 digital token deployed on BNB Smart Chain (Chain ID 56). The project focuses on clear public documentation, verifiable on-chain parameters, and honest disclosure of current status, risks, and pending decisions.

> **Important correction from v1.0:** Whitepaper v1.0 described BHRT as *"Decentralized — No central authority controls the ecosystem"* and *"Community Driven — Built for and governed by the community."* Those statements are **removed** in this draft because:
> - Smart-contract ownership (`owner()`) is **not renounced**.
> - No on-chain community governance mechanism (such as a DAO or token-holder voting contract) is implemented or claimed.

---

## 2. Verified Token Parameters

| Parameter | Verified Value |
|---|---|
| Token Name | Bharat Coin |
| Symbol | BHRT |
| Network | BNB Smart Chain (Chain ID 56) |
| Standard | BEP-20 |
| Decimals | 18 |
| Contract Address | `0x8e5D54b988062f962Bb6E353044Df73c91Cb088F` |
| Total Supply (`totalSupply()`) | 1,000,000,000 BHRT (`1000000000000000000000000000` raw units) |
| On-Chain Owner (`owner()`) | `0x2901fb75268dc9679a6f32c9f3281561a1dce171` |
| Ownership Renounced | **No** (`false`) |
| Transfer Tax (`taxEnabled()`) | **Active (`true`) — 0.5% total on non-exempt transfers** (`buyTax = 25` + `sellTax = 25`, i.e., `50 / 10000`) |
| Tax Wallet (`taxWallet()`) | `0x2901fb75268dc9679a6f32c9f3281561a1dce171` |
| Tax-Exempt Addresses (`isTaxExempt()`) | Owner (`0x2901fb75268dc9679a6f32c9f3281561a1dce171`) and contract (`0x8e5D54b988062f962Bb6E353044Df73c91Cb088F`) only; immutable (no setter) |
| Proxy / Upgradeable | **No** (`isProxy: false`, Sourcify exact match) |
| Verified Source | Sourcify `exact_match` (creation + runtime, `solc 0.8.20+commit.a1b79de6`, verified `2025-12-25T18:07:54Z`) · https://bscscan.com/address/0x8e5D54b988062f962Bb6E353044Df73c91Cb088F#code |

---

## 3. Contract Ownership, Tax & Verified Permissions

Source verified via **Sourcify exact match** (`creationMatch: exact_match`, `runtimeMatch: exact_match`, `contracts/bharatcoin.sol`, compiler `solc 0.8.20+commit.a1b79de6`, `isProxy: false`) and cross-checked with live BSC mainnet RPC calls on 2026-12-31.

- **Active owner:** `owner()` is `0x2901fb75268dc9679a6f32c9f3281561a1dce171` (**not renounced**).
- **Exact `onlyOwner` functions (2 total):**
  1. `disableTaxForever() external onlyOwner` — irreversibly sets `buyTax = 0`, `sellTax = 0`, and `taxEnabled = false`.
  2. `renounceOwnership() external onlyOwner` — irreversibly sets `owner = address(0)`.
- **Verified limitations (NOT present in contract source):**
  - Cannot increase or re-enable taxes (no tax setter; only `disableTaxForever()`).
  - Cannot change `taxWallet` or `isTaxExempt` (no setters).
  - Cannot mint or burn tokens (`totalSupply()` is `pure` and fixed at `1,000,000,000 * 10**18`).
  - Cannot pause trading or disable transfers (no pause flag).
  - Cannot blacklist or freeze addresses (no blacklist mapping).
  - Cannot withdraw funds or rescue tokens (no withdraw function).
  - Cannot transfer ownership to another address (only renounce to `address(0)`).
  - Not upgradeable (`isProxy: false`).
- **Active 0.5% transfer tax disclosure:** In `_transfer()`, whenever `taxEnabled` is `true` and **neither** `from` nor `to` is in `isTaxExempt`, the contract deducts `(amount * (buyTax + sellTax)) / 10000` (`50 / 10000` = **0.5%**) and sends it to `taxWallet` (`0x2901fb75268dc9679a6f32c9f3281561a1dce171`). Only the owner wallet and the token contract itself are tax-exempt. The payment receiving address `0xA840bcA1db5338e4570B31353A1B0f2bD221531A` is **not** tax-exempt.
- **No community governance:** No on-chain voting, proposal, or DAO governance contract is deployed or claimed.

---

## 4. Presale Structure & Verified Terms

| Parameter | Value / Status |
|---|---|
| Presale Allocation Cap | **400,000,000 BHRT** (40% of total supply, **including bonuses**) |
| Base Price | **0.27778 USDT per 1,000 BHRT** (server-side exact integer arithmetic) |
| Bonus Tier 1 | **5%** on order subtotal **strictly above 50 USDT** |
| Bonus Tier 2 | **10%** on order subtotal **strictly above 100 USDT** |
| Delivery Network | **BNB Smart Chain (BEP-20)** regardless of payment chain |
| Quote Validity | 30 minutes (server-side exchange rates; stale >120s and future-dated >30s rejected) |
| Supported Payment Methods | 6 built, **all currently disabled**: BSC USDT (BEP-20), BSC BNB, TRON USDT (TRC-20), TRON TRX, Ethereum ETH, Bitcoin BTC |
| Public Checkout Status | **Disabled** (`paymentsEnabled: false`) |
| Delivery Timing Target | **Within 7 business days** after payment verification and admin approval (target, not an automatic SLA) |
| Vesting / Lock-up Schedule | **None (no vesting)** — immediate delivery upon admin approval, subject to the 7-business-day target |
| Delivery Source Wallet | Tax-exempt owner wallet: `0x2901fb75268dc9679a6f32c9f3281561a1dce171` (keep 0.5% transfer tax enabled; `disableTaxForever()` will NOT be called) |
| Unused Presale Allocation | Remains reserved in treasury |

### Treasury Receiving Addresses (All Currently Disabled)

| Network | Asset | Receiving Address | Token Contract | Decimals | Min Confs |
|---|---|---|---|---|---|
| BSC (56) | USDT (BEP-20) | `0xA840bcA1db5338e4570B31353A1B0f2bD221531A` | `0x55d398326f99059fF775485246999027B3197955` | 18 | 15 |
| BSC (56) | BNB (native) | `0xA840bcA1db5338e4570B31353A1B0f2bD221531A` | native | 18 | 15 |
| TRON | USDT (TRC-20) | `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW` | `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` | 6 | 20 |
| TRON | TRX (native) | `TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW` | native | 6 | 20 |
| Ethereum (1) | ETH (native) | `0xA840bcA1db5338e4570B31353A1B0f2bD221531A` | native | 18 | 12 |
| Bitcoin | BTC (mainnet) | `bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt` | native | 8 | 3 |

---

## 5. Token Allocation (Approved Policy — Non-Presale Reserved)

| Category | Allocation | Status |
|---|---|---|
| Presale Allocation Cap (incl. bonuses) | Up to 400,000,000 BHRT (40% of total supply) | Defined & enforced in presale backend; unused portion remains in treasury |
| Remaining Non-Presale Supply | 600,000,000 BHRT (60% of total supply) | **Reserved in treasury** for now; no sub-allocation percentages approved or published |

Total supply is 1,000,000,000 BHRT. No specific percentages for Community, Liquidity Pool, Development, or Marketing are published or claimed while those 600,000,000 BHRT remain reserved in treasury.

### Approved Exception & Refund Policies *(Legal Review Pending)*
- **Transfer tax:** Keep existing **0.5%** transfer tax enabled on non-exempt transfers (`disableTaxForever()` will not be called). Presale BHRT deliveries must originate from the tax-exempt owner wallet (`0x2901fb75268dc9679a6f32c9f3281561a1dce171`).
- **Underpayments:** Held for buyer top-up (never auto-allocated).
- **Overpayments:** Held for manual admin review; no automatic extra BHRT is allocated.
- **Wrong-network / misdirected transfers:** Best-effort recovery only; no guaranteed refund or recovery.
- **Legal status:** Independent **Indian VDA / FIU-IND** legal and regulatory review remains **mandatory before enabling public sales**. Approved project policies are not legal advice or regulatory approval.

---

## 6. Security, Audits, Liquidity & Partnerships Status

- **Independent security audit:** **None claimed or published.** Verified source code on BscScan is not an independent security audit.
- **DEX liquidity lock:** **None published** on this website.
- **Partnerships / exchange listings:** **None claimed.** Any future listing applications or collaborations will only be announced after confirmation.
- **Payment verification architecture:** Submitted transaction hashes never auto-allocate tokens. Server-side verifiers independently validate chain ID/genesis, receipt status, canonical block hash, sender, recipient, token contract, exact raw amount, transfer index, and confirmation depth before signing an HMAC attestation verified inside PostgreSQL.
- **No third-party QR image servers:** Checkout does not transmit receiving addresses or order amounts to external QR generators.

---

## 7. High-Level Roadmap (Non-Binding)

The following items are directional focus areas only. Timelines and outcomes are not guaranteed.

- **Phase 1 — Foundation:** Public website, official social channels, BSC token deployment, BscScan verification, and transparency/legal pages.
- **Phase 2 — Documentation & Review:** Finalize this v1.1 whitepaper after verifying exact `owner()` permissions from BscScan source, publish delivery/vesting policy, publish non-presale tokenomics percentages, and complete independent legal/regulatory review (including Indian VDA / FIU-IND assessment).
- **Phase 3 — Controlled Testing & Ecosystem:** Controlled small-value live payment testing (only after owner sign-off and legal clearance), community updates, and future utility/listing evaluations only when confirmed.

---

## 8. Risk Disclosures & Legal Notice

Digital assets are highly volatile and speculative and may lose all value. Blockchain transactions are irreversible; sending funds on the wrong network or to the wrong address can cause permanent loss. Exchange withdrawal fees can cause underpayments that cannot be auto-allocated. Smart-contract ownership is **not renounced**, and no independent audit is claimed.

Nothing in this draft whitepaper constitutes financial, investment, legal, or tax advice, or an offer to sell tokens in any jurisdiction where doing so would be unlawful. Regulatory status varies by jurisdiction; participants are responsible for complying with applicable local laws.

---

*Draft prepared 2026-12-31. Original `Bharat_Coin_Whitepaper_v1.0.pdf` preserved unchanged for audit history.*
