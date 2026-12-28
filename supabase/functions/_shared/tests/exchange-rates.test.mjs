import test from "node:test";
import assert from "node:assert/strict";
import { getTrustedUsdtPerAssetRate, rateAsDecimal } from "../exchange-rates.mjs";

test("trusted asset prices are converted to USDT using integer decimal arithmetic", () => {
  assert.equal(rateAsDecimal("600.25", "1.0005"), "599.950024987506246877");
  assert.equal(rateAsDecimal("1e-8", "1"), "0.00000001");
});

test("native asset rate lookup requires fresh timestamps for asset and USDT", async () => {
  const now = 1_800_000_000_000;
  const updated = now / 1000 - 20;
  let requested;
  const result = await getTrustedUsdtPerAssetRate({
    network: "BSC", asset: "BNB", now,
    fetchImpl: async (url, init) => {
      requested = { url: String(url), headers: init.headers };
      return new Response(JSON.stringify({
        binancecoin: { usd: 600, last_updated_at: updated },
        tether: { usd: 1.0001, last_updated_at: updated },
      }));
    },
  });
  assert.equal(result.rate, "599.940005999400059994");
  assert.equal(result.updatedAt, updated);
  assert.match(requested.url, /include_last_updated_at=true/);
  assert.equal(requested.headers.accept, "application/json");
});

test("stale, future, failed and malformed rate responses are rejected", async () => {
  const now = 1_800_000_000_000;
  const responseFor = (updated, usdtUpdated = updated) => async () => new Response(JSON.stringify({
    ethereum: { usd: 2000, last_updated_at: updated },
    tether: { usd: 1, last_updated_at: usdtUpdated },
  }));
  await assert.rejects(() => getTrustedUsdtPerAssetRate({ network: "ETHEREUM", asset: "ETH", now, fetchImpl: responseFor(now / 1000 - 121) }), /stale/);
  await assert.rejects(() => getTrustedUsdtPerAssetRate({ network: "ETHEREUM", asset: "ETH", now, fetchImpl: responseFor(now / 1000 + 31) }), /future-dated/);
  // Future-dated asset timestamp must not be masked by an older USDT timestamp.
  await assert.rejects(() => getTrustedUsdtPerAssetRate({ network: "ETHEREUM", asset: "ETH", now, fetchImpl: responseFor(now / 1000 + 60, now / 1000 - 10) }), /future-dated/);
  await assert.rejects(() => getTrustedUsdtPerAssetRate({ network: "ETHEREUM", asset: "ETH", now, fetchImpl: async () => new Response("", { status: 429 }) }), /HTTP 429/);
  await assert.rejects(() => getTrustedUsdtPerAssetRate({ network: "ETHEREUM", asset: "ETH", now, fetchImpl: async () => new Response(JSON.stringify({ ethereum: {}, tether: {} })) }), /stale/);
  assert.throws(() => rateAsDecimal(NaN, 1), /non-finite/);
  assert.throws(() => rateAsDecimal(Infinity, 1), /non-finite/);
  assert.throws(() => rateAsDecimal(0, 1), /non-positive/);
  assert.throws(() => rateAsDecimal(-5, 1), /invalid decimal/);
});

test("USDT methods use the fixed par without an external rate", async () => {
  const result = await getTrustedUsdtPerAssetRate({ network: "TRON", asset: "USDT", now: 1_800_000_000_000, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(result.rate, "1");
});
