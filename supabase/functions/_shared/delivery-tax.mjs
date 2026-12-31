export const BHRT_CONTRACT = "0x8e5d54b988062f962bb6e353044df73c91cb088f";
export const TAX_ENABLED_SELECTOR = "0x870bd30b";
export const IS_TAX_EXEMPT_SELECTOR = "0x16c2be6b";
export const BUY_TAX_SELECTOR = "0x4f7041a5";
export const SELL_TAX_SELECTOR = "0xcc1776d3";

export function encodeIsTaxExemptCall(address) {
  const clean = String(address || "").trim().toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(clean)) {
    throw new Error("Invalid EVM address for isTaxExempt call");
  }
  return `${IS_TAX_EXEMPT_SELECTOR}${"0".repeat(24)}${clean.slice(2)}`;
}

export function decodeBoolResult(hex) {
  if (typeof hex !== "string" || !/^0x[a-f0-9]{64}$/i.test(hex)) {
    throw new Error("Malformed boolean RPC response");
  }
  const value = BigInt(hex);
  if (value !== 0n && value !== 1n) {
    throw new Error("Non-boolean RPC response");
  }
  return value === 1n;
}

export function evaluateDeliveryTaxSafety({ taxEnabled, fromExempt, toExempt }) {
  if (typeof taxEnabled !== "boolean") {
    throw new Error("taxEnabled must be a boolean");
  }
  if (!taxEnabled) {
    return { safe: true, reason: "tax_disabled" };
  }
  if (fromExempt === true) {
    return { safe: true, reason: "sender_tax_exempt" };
  }
  if (toExempt === true) {
    return { safe: true, reason: "recipient_tax_exempt" };
  }
  return {
    safe: false,
    reason: "non_exempt_delivery_would_incur_tax",
  };
}

export async function checkBhrtDeliveryTaxSafety({
  rpc,
  contractAddress = BHRT_CONTRACT,
  from,
  to,
}) {
  const taxEnabledHex = await rpc("eth_call", [
    { to: contractAddress, data: TAX_ENABLED_SELECTOR },
    "latest",
  ]);
  const taxEnabled = decodeBoolResult(taxEnabledHex);
  if (!taxEnabled) {
    return evaluateDeliveryTaxSafety({ taxEnabled: false, fromExempt: false, toExempt: false });
  }
  const [fromExemptHex, toExemptHex] = await Promise.all([
    rpc("eth_call", [{ to: contractAddress, data: encodeIsTaxExemptCall(from) }, "latest"]),
    rpc("eth_call", [{ to: contractAddress, data: encodeIsTaxExemptCall(to) }, "latest"]),
  ]);
  return evaluateDeliveryTaxSafety({
    taxEnabled: true,
    fromExempt: decodeBoolResult(fromExemptHex),
    toExempt: decodeBoolResult(toExemptHex),
  });
}
