const COIN_IDS = Object.freeze({
  "BSC:BNB": "binancecoin",
  "TRON:TRX": "tron",
  "ETHEREUM:ETH": "ethereum",
  "BITCOIN:BTC": "bitcoin",
});

function decimalParts(value) {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new Error("Rate provider returned an invalid decimal price");
  let digits = `${match[1]}${match[2] || ""}`.replace(/^0+(?=\d)/, "");
  let scale = (match[2] || "").length - Number(match[3] || 0);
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
  const whole = rounded / (10n ** BigInt(precision));
  const fraction = (rounded % (10n ** BigInt(precision))).toString().padStart(precision, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export async function getTrustedUsdtPerAssetRate({
  network, asset, fetchImpl = fetch, now = Date.now(), maxAgeSeconds = 120,
  apiUrl = "https://api.coingecko.com/api/v3/simple/price", apiKey = "",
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
  if (apiKey) headers["x-cg-demo-api-key"] = apiKey;
  const response = await fetchImpl(url, { headers });
  if (!response.ok) throw new Error(`Rate provider HTTP ${response.status}`);
  const data = await response.json();
  const assetPrice = data?.[coinId];
  const usdtPrice = data?.tether;
  const updatedAt = Math.min(Number(assetPrice?.last_updated_at), Number(usdtPrice?.last_updated_at));
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(updatedAt) || updatedAt > nowSeconds + 30 || nowSeconds - updatedAt > maxAgeSeconds) {
    throw new Error("Exchange rate is missing, future-dated, or stale");
  }
  return {
    rate: rateAsDecimal(assetPrice.usd, usdtPrice.usd),
    updatedAt,
    provider: "CoinGecko simple/price",
  };
}

export { rateAsDecimal };
