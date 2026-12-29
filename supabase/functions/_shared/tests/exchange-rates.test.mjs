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

test("CoinGecko API key uses demo header on api.coingecko.com and pro header on pro-api.coingecko.com", async () => {
  const now = 1_800_000_000_000;
  const updated = now / 1000 - 10;
  const headersFor = async (apiUrl, apiKey) => {
    let seen;
    await getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now, apiUrl, apiKey,
      fetchImpl: async (_url, init) => {
        seen = init.headers;
        return new Response(JSON.stringify({
          ethereum: { usd: 2500, last_updated_at: updated },
          tether: { usd: 1, last_updated_at: updated },
        }));
      },
    });
    return seen;
  };
  assert.equal((await headersFor("https://api.coingecko.com/api/v3/simple/price", "demo-k"))["x-cg-demo-api-key"], "demo-k");
  assert.equal((await headersFor("https://pro-api.coingecko.com/api/v3/simple/price", "pro-k"))["x-cg-pro-api-key"], "pro-k");
});

test("primary success does not call secondary fallback provider", async () => {
  const now = 1_800_000_000_000;
  const updated = now / 1000 - 15;
  const calls = [];
  const result = await getTrustedUsdtPerAssetRate({
    network: "BITCOIN", asset: "BTC", now,
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({
        bitcoin: { usd: 50000, last_updated_at: updated },
        tether: { usd: 1, last_updated_at: updated },
      }));
    },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /coingecko\.com/);
  assert.equal(result.provider, "CoinGecko simple/price");
  assert.equal(result.rate, "50000");
});

test("falls back to OKX ticker when CoinGecko rate-limits, is stale, or fails", async () => {
  const now = 1_800_000_000_000;
  const tsMs = String(now - 5_000);
  const calls = [];
  const result = await getTrustedUsdtPerAssetRate({
    network: "BSC", asset: "BNB", now,
    fetchImpl: async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("coingecko.com")) return new Response("", { status: 429 });
      return new Response(JSON.stringify({
        code: "0",
        data: [{ instId: "BNB-USDT", last: "458.39", ts: tsMs }],
      }));
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /coingecko\.com/);
  assert.match(calls[1], /okx\.com.*instId=BNB-USDT/);
  assert.equal(result.provider, "OKX ticker");
  assert.equal(result.rate, "458.39");
  assert.equal(result.updatedAt, Math.floor(Number(tsMs) / 1000));
});

test("rejects when both providers fail and preserves both failure reasons", async () => {
  const now = 1_800_000_000_000;
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "TRON", asset: "TRX", now,
      fetchImpl: async (url) => {
        if (String(url).includes("coingecko.com")) return new Response("", { status: 429 });
        return new Response("", { status: 503 });
      },
    }),
    /All exchange rate providers failed.*HTTP 429.*HTTP 503/,
  );
});

test("rejects stale, future-dated, and malformed OKX fallback responses", async () => {
  const now = 1_800_000_000_000;
  const makeFetch = (okxPayload) => async (url) => {
    if (String(url).includes("coingecko.com")) return new Response("", { status: 429 });
    return new Response(JSON.stringify(okxPayload));
  };
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "0", data: [{ instId: "ETH-USDT", last: "1550", ts: String(now - 121_000) }] }),
    }),
    /stale/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "0", data: [{ instId: "ETH-USDT", last: "1550", ts: String(now + 31_000) }] }),
    }),
    /future-dated/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "1", data: [] }),
    }),
    /invalid schema/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "0", data: [{ instId: "BTC-USDT", last: "48000", ts: String(now) }] }),
    }),
    /mismatched instrument/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "0", data: [{ instId: "ETH-USDT", last: "0", ts: String(now) }] }),
    }),
    /non-positive/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: "0", data: [{ instId: "ETH-USDT", last: "1550", ts: "not-a-ts" }] }),
    }),
    /invalid timestamp/,
  );
  await assert.rejects(
    () => getTrustedUsdtPerAssetRate({
      network: "ETHEREUM", asset: "ETH", now,
      fetchImpl: makeFetch({ code: 0, data: [{ instId: "ETH-USDT", last: "1550", ts: String(now) }] }),
    }),
    /invalid schema/,
  );
});

test("falls back to OKX ticker when CoinGecko times out", async () => {
  const now = 1_800_000_000_000;
  const tsMs = String(now - 3_000);
  const calls = [];
  const result = await getTrustedUsdtPerAssetRate({
    network: "ETHEREUM", asset: "ETH", now,
    fetchImpl: async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("coingecko.com")) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return new Response(JSON.stringify({
        code: "0",
        data: [{ instId: "ETH-USDT", last: "1548.25", ts: tsMs }],
      }));
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /coingecko\.com/);
  assert.match(calls[1], /okx\.com.*instId=ETH-USDT/);
  assert.equal(result.provider, "OKX ticker");
  assert.equal(result.rate, "1548.25");
  assert.equal(result.updatedAt, Math.floor(Number(tsMs) / 1000));
});

test("falls back to OKX ticker when CoinGecko returns a stale response", async () => {
  const now = 1_800_000_000_000;
  const staleUpdated = now / 1000 - 180;
  const tsMs = String(now - 4_000);
  const calls = [];
  const result = await getTrustedUsdtPerAssetRate({
    network: "BITCOIN", asset: "BTC", now,
    fetchImpl: async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes("coingecko.com")) {
        return new Response(JSON.stringify({
          bitcoin: { usd: 48000, last_updated_at: staleUpdated },
          tether: { usd: 1, last_updated_at: staleUpdated },
        }));
      }
      return new Response(JSON.stringify({
        code: "0",
        data: [{ instId: "BTC-USDT", last: "48250.5", ts: tsMs }],
      }));
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /coingecko\.com/);
  assert.match(calls[1], /okx\.com.*instId=BTC-USDT/);
  assert.equal(result.provider, "OKX ticker");
  assert.equal(result.rate, "48250.5");
  assert.equal(result.updatedAt, Math.floor(Number(tsMs) / 1000));
});
