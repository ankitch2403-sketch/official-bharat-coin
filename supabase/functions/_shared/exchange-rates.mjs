const COIN_IDS = Object.freeze({
  "BSC:BNB": "binancecoin",
  "TRON:TRX": "tron",
  "ETHEREUM:ETH": "ethereum",
  "BITCOIN:BTC": "bitcoin",
});
const DEFAULT_TIMEOUT_MS = 8_000;

function decimalParts(value) {
  if (value === null || value === undefined || typeof value === "boolean") {
    throw new Error("Rate provider returned an invalid decimal price");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error("Rate provider returned a non-finite price");
  }
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new Error("Rate provider returned an invalid decimal price");
  let digits = `${match[1]}${match[2] || ""}`.replace(/^0+(?=\d)/, "");
  let scale = (match[2] || "").length - Number(match[3] || 0);
  if (!Number.isSafeInteger(scale) || Math.abs(scale) > 100) {
    throw new Error("Rate provider returned an out-of-range price exponent");
  }
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  return { raw: BigInt(digits), scale };
}

function rateAsDecimal(assetUsd, usdtUsd, precision = 18) {
  const asset = decimalParts(assetUsd);
  const usdt = decimalParts(usdtUsd);
  if (asset.raw <= 0n || usdt.raw <= 0n) throw new Error("Rate provider returned a non-positive price");
  const numerator = asset.raw * (10n ** BigInt(usdt.scale)) * (10n ** BigInt(precision));
  const denominator = usdt.raw * (10n ** BigInt(asset.scale));
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded <= 0n) throw new Error("Computed exchange rate rounded to zero");
  const whole = rounded / (10n ** BigInt(precision));
  const fraction = (rounded % (10n ** BigInt(precision))).toString().padStart(precision, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function validateTimestamp(value, nowSeconds, maxAgeSeconds) {
  const ts = Number(value);
  if (!Number.isSafeInteger(ts) || ts <= 0 || ts > nowSeconds + 30 || nowSeconds - ts > maxAgeSeconds) {
    throw new Error("Exchange rate is missing, future-dated, or stale");
  }
  return ts;
}

export async function getTrustedUsdtPerAssetRate({
  network, asset, fetchImpl = fetch, now = Date.now(), maxAgeSeconds = 120,
  apiUrl = "https://api.coingecko.com/api/v3/simple/price", apiKey = "", timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const key = `${String(network).toUpperCase()}:${String(asset).toUpperCase()}`;
  if (key === "BSC:USDT" || key === "TRON:USDT") {
    return { rate: "1", updatedAt: Math.floor(now / 1000), provider: "USDT par" };
  }
  const coinId = COIN_IDS[key];
  if (!coinId) throw new Error("Unsupported payment method for USDT pricing");
  const url = new URL(apiUrl);
  url.searchParams.set("ids", `${coinId},tether`);
  url.searchParams.set("vs_currencies", "usd");
  url.searchParams.set("include_last_updated_at", "true");
  const headers = { accept: "application/json" };
  if (apiKey) {
    headers[url.hostname === "pro-api.coingecko.com" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = apiKey;
  }
  const signal = typeof AbortSignal?.timeout === "function" && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const response = await fetchImpl(url, { headers, signal });
  if (!response.ok) throw new Error(`Rate provider HTTP ${response.status}`);
  const data = await response.json();
  const assetPrice = data?.[coinId];
  const usdtPrice = data?.tether;
  const nowSeconds = Math.floor(now / 1000);
  // Check each timestamp independently so a future-dated asset quote cannot be masked by an older USDT quote.
  const assetUpdatedAt = validateTimestamp(assetPrice?.last_updated_at, nowSeconds, maxAgeSeconds);
  const usdtUpdatedAt = validateTimestamp(usdtPrice?.last_updated_at, nowSeconds, maxAgeSeconds);
  const updatedAt = Math.min(assetUpdatedAt, usdtUpdatedAt);
  return {
    rate: rateAsDecimal(assetPrice?.usd, usdtPrice?.usd),
    updatedAt,
    provider: "CoinGecko simple/price",
  };
}

export { rateAsDecimal };
