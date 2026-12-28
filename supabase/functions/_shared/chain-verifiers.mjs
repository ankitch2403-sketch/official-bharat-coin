import { classifyRawAmount, validateTxHash } from "./payment-methods.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const EVM_CHAIN_IDS = Object.freeze({ BSC: 56, ETHEREUM: 1 });
const DEFAULT_PROVIDERS = Object.freeze({
  BSC: "https://bsc-dataseed.binance.org",
  ETHEREUM: "https://ethereum-rpc.publicnode.com",
  TRON: "https://api.trongrid.io",
  BITCOIN: "https://blockstream.info/api",
});

const lower = (value) => String(value ?? "").toLowerCase();
const fail = (reason, details = {}) => ({ status: "rejected", reason, ...details });
const pending = (reason, details = {}) => ({ status: "pending_verification", reason, ...details });

function positiveRaw(value, name) {
  const text = String(value ?? "");
  if (!/^\d+$/.test(text) || BigInt(text) <= 0n) throw new Error(`${name} must be a positive integer`);
  return BigInt(text);
}

function classify(actual, expected, common) {
  const status = classifyRawAmount(actual.toString(), expected.toString());
  return { ...common, status, actual_amount_raw: actual.toString(), expected_amount_raw: expected.toString() };
}

async function jsonRpc(url, fetchImpl, method, params) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error || body.result === undefined) throw new Error("RPC returned an error or no result");
  return body.result;
}

export async function verifyEvmPayment({
  network, asset, txHash, sender, recipient, tokenContract = null,
  expectedRaw, minConfirmations, providerUrl, fetchImpl = fetch,
}) {
  asset = String(asset).toUpperCase();
  network = String(network).toUpperCase();
  const method = `${String(network).toUpperCase()}:${String(asset).toUpperCase()}`;
  if (!new Set(["BSC:USDT", "BSC:BNB", "ETHEREUM:ETH"]).has(method)) return fail("unsupported_method");
  if (!validateTxHash(network, txHash)) return fail("invalid_transaction_hash");
  if (!/^0x[0-9a-f]{40}$/i.test(String(sender)) || !/^0x[0-9a-f]{40}$/i.test(String(recipient))) return fail("invalid_wallet");
  const native = asset !== "USDT";
  if (native && tokenContract) return fail("unexpected_token_contract");
  if (!native && !/^0x[0-9a-f]{40}$/i.test(String(tokenContract))) return fail("invalid_token_contract_configuration");
  const expected = positiveRaw(expectedRaw, "expected amount");
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw new Error("Invalid confirmation requirement");
  const url = providerUrl || DEFAULT_PROVIDERS[network];
  if (!url) throw new Error("No EVM RPC provider configured");

  const [chainHex, receipt, transaction, latestHex] = await Promise.all([
    jsonRpc(url, fetchImpl, "eth_chainId", []),
    jsonRpc(url, fetchImpl, "eth_getTransactionReceipt", [txHash]),
    jsonRpc(url, fetchImpl, "eth_getTransactionByHash", [txHash]),
    jsonRpc(url, fetchImpl, "eth_blockNumber", []),
  ]);
  const expectedChain = EVM_CHAIN_IDS[network];
  if (Number(BigInt(chainHex)) !== expectedChain) return fail("wrong_network", { expected_chain_id: expectedChain });
  if (!receipt || !transaction) return pending("transaction_not_found");
  if (lower(receipt.transactionHash) !== lower(txHash)) return fail("transaction_hash_mismatch");
  if (receipt.status !== "0x1") return fail("transaction_failed");
  if (!/^0x[0-9a-f]{64}$/i.test(String(receipt.blockHash)) || !/^0x[0-9a-f]+$/i.test(String(receipt.blockNumber))) return fail("invalid_receipt");
  const block = await jsonRpc(url, fetchImpl, "eth_getBlockByNumber", [receipt.blockNumber, false]);
  if (!block || lower(block.hash) !== lower(receipt.blockHash)) return pending("receipt_not_canonical");
  const confirmations = Number(BigInt(latestHex) - BigInt(receipt.blockNumber) + 1n);
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) return pending("invalid_confirmation_depth");
  if (lower(transaction.from) !== lower(sender)) return fail("wrong_sender", { confirmations });

  let actual;
  let transferIndex = 0;
  if (native) {
    if (lower(transaction.to) !== lower(recipient)) return fail("wrong_recipient", { confirmations });
    if (!/^0x[0-9a-f]+$/i.test(String(transaction.value))) return fail("invalid_native_amount", { confirmations });
    actual = BigInt(transaction.value);
  } else {
    if (lower(transaction.to) !== lower(tokenContract)) return fail("wrong_token_contract", { confirmations });
    const matches = (Array.isArray(receipt.logs) ? receipt.logs : []).filter((log) =>
      lower(log.address) === lower(tokenContract)
      && log.topics?.length === 3
      && lower(log.topics[0]) === TRANSFER_TOPIC
      && lower(`0x${String(log.topics[1]).slice(-40)}`) === lower(sender)
      && lower(`0x${String(log.topics[2]).slice(-40)}`) === lower(recipient)
      && /^0x[0-9a-f]+$/i.test(String(log.data))
      && /^0x[0-9a-f]+$/i.test(String(log.logIndex))
    );
    if (matches.length !== 1) return fail(matches.length ? "ambiguous_matching_transfers" : "matching_transfer_not_found", { confirmations });
    actual = BigInt(matches[0].data);
    transferIndex = Number(BigInt(matches[0].logIndex));
    if (!Number.isSafeInteger(transferIndex) || transferIndex < 0) return fail("invalid_transfer_index", { confirmations });
  }
  if (actual <= 0n) return fail("zero_amount", { confirmations });
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(actual, expected, {
    network, asset, tx_hash: lower(txHash), sender: lower(sender), recipient: lower(recipient),
    token_contract: tokenContract ? lower(tokenContract) : null,
    transfer_index: transferIndex, confirmations, block_hash: lower(receipt.blockHash),
    chain_id: expectedChain, provider: "evm-json-rpc",
  });
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function decodeBase58(text) {
  let value = 0n;
  for (const character of text) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) throw new Error("Invalid Base58 character");
    value = value * 58n + BigInt(digit);
  }
  let hex = value.toString(16).padStart(2, "0");
  for (const character of text) {
    if (character !== "1") break;
    hex = `00${hex}`;
  }
  return Uint8Array.from(hex.match(/../g) || [], (pair) => Number.parseInt(pair, 16));
}
async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}
function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function tronAddressHex(address) {
  const decoded = decodeBase58(String(address));
  if (decoded.length !== 25) throw new Error("Invalid TRON address length");
  const payload = decoded.slice(0, 21);
  const checksum = decoded.slice(21);
  const expected = (await sha256(await sha256(payload))).slice(0, 4);
  if (bytesToHex(checksum) !== bytesToHex(expected) || payload[0] !== 0x41) throw new Error("Invalid TRON address checksum or network prefix");
  return bytesToHex(payload);
}
export { tronAddressHex };

async function tronRequest(base, fetchImpl, path, body, apiKey = "") {
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["TRON-PRO-API-KEY"] = apiKey;
  const response = await fetchImpl(`${base.replace(/\/$/, "")}${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`TRON API HTTP ${response.status}`);
  return response.json();
}

export async function verifyTronPayment({
  asset, txHash, sender, recipient, tokenContract = null,
  expectedRaw, minConfirmations, providerUrl, apiKey = "", fetchImpl = fetch,
}) {
  asset = String(asset).toUpperCase();
  if (!new Set(["USDT", "TRX"]).has(String(asset).toUpperCase())) return fail("unsupported_method");
  if (!validateTxHash("TRON", txHash)) return fail("invalid_transaction_hash");
  const expected = positiveRaw(expectedRaw, "expected amount");
  const native = asset === "TRX";
  if (native && tokenContract) return fail("unexpected_token_contract");
  if (!native && !tokenContract) return fail("invalid_token_contract_configuration");
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw new Error("Invalid confirmation requirement");
  const url = providerUrl || DEFAULT_PROVIDERS.TRON;
  const [senderHex, recipientHex, contractHex] = await Promise.all([
    tronAddressHex(sender), tronAddressHex(recipient), tokenContract ? tronAddressHex(tokenContract) : Promise.resolve(null),
  ]);
  const [tx, info, tip] = await Promise.all([
    tronRequest(url, fetchImpl, "/walletsolidity/gettransactionbyid", { value: txHash }, apiKey),
    tronRequest(url, fetchImpl, "/walletsolidity/gettransactioninfobyid", { value: txHash }, apiKey),
    tronRequest(url, fetchImpl, "/walletsolidity/getnowblock", {}, apiKey),
  ]);
  if (!tx?.txID || !info?.id) return pending("transaction_not_solidified");
  if (lower(tx.txID) !== lower(txHash) || lower(info.id) !== lower(txHash)) return fail("transaction_hash_mismatch");
  if (tx.ret?.some((entry) => entry.contractRet && entry.contractRet !== "SUCCESS") || info.result === "FAILED") return fail("transaction_failed");
  const result = info.receipt?.result;
  if (result && result !== "SUCCESS") return fail("transaction_failed");
  if (!Number.isSafeInteger(info.blockNumber) || !Number.isSafeInteger(tip?.block_header?.raw_data?.number)) return pending("block_height_unavailable");
  const confirmations = tip.block_header.raw_data.number - info.blockNumber + 1;
  if (confirmations < 1) return pending("transaction_not_solidified");
  const block = await tronRequest(url, fetchImpl, "/walletsolidity/getblockbynum", { num: info.blockNumber }, apiKey);
  if (!/^[0-9a-f]{64}$/i.test(String(block?.blockID || ""))) return pending("canonical_block_unavailable", { confirmations });
  const contract = tx.raw_data?.contract?.[0];
  if (!contract) return fail("transaction_contract_missing", { confirmations });
  let actual;
  let transferIndex = 0;
  if (native) {
    if (contract.type !== "TransferContract") return fail("wrong_asset_contract", { confirmations });
    const value = contract.parameter?.value;
    if (lower(value?.owner_address) !== senderHex) return fail("wrong_sender", { confirmations });
    if (lower(value?.to_address) !== recipientHex) return fail("wrong_recipient", { confirmations });
    if (!Number.isSafeInteger(value?.amount) || value.amount <= 0) return fail("invalid_native_amount", { confirmations });
    actual = BigInt(value.amount);
  } else {
    if (contract.type !== "TriggerSmartContract" || lower(contract.parameter?.value?.contract_address) !== contractHex) return fail("wrong_token_contract", { confirmations });
    const matches = (Array.isArray(info.log) ? info.log : []).filter((log) => {
      const topics = log.topics || [];
      const from = topics[1] ? `41${topics[1].slice(-40)}` : "";
      const to = topics[2] ? `41${topics[2].slice(-40)}` : "";
      return lower(log.address) === contractHex.slice(2)
        && lower(topics[0]) === TRANSFER_TOPIC.slice(2)
        && lower(from) === senderHex && lower(to) === recipientHex
        && /^0x[0-9a-f]+$/i.test(String(log.data));
    });
    if (matches.length !== 1) return fail(matches.length ? "ambiguous_matching_transfers" : "matching_transfer_not_found", { confirmations });
    actual = BigInt(matches[0].data);
    transferIndex = info.log.indexOf(matches[0]);
  }
  if (actual <= 0n) return fail("zero_amount", { confirmations });
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(actual, expected, {
    network: "TRON", asset, tx_hash: lower(txHash), sender, recipient,
    token_contract: tokenContract, transfer_index: transferIndex, confirmations,
    block_hash: String(block.blockID).toLowerCase(), chain_id: 728126428, provider: "tron-solidified-api",
  });
}

async function esplora(base, fetchImpl, path) {
  const response = await fetchImpl(`${base.replace(/\/$/, "")}${path}`, { headers: { accept: "application/json" } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Bitcoin API HTTP ${response.status}`);
  if (path === "/blocks/tip/height" || path.startsWith("/block-height/")) return response.text();
  return response.json();
}

export async function verifyBitcoinPayment({
  txHash, sender, recipient, expectedRaw, minConfirmations,
  providerUrl, fetchImpl = fetch,
}) {
  if (!validateTxHash("BITCOIN", txHash)) return fail("invalid_transaction_hash");
  const expected = positiveRaw(expectedRaw, "expected amount");
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw new Error("Invalid confirmation requirement");
  const url = providerUrl || DEFAULT_PROVIDERS.BITCOIN;
  const tx = await esplora(url, fetchImpl, `/tx/${txHash.toLowerCase()}`);
  if (!tx) return pending("transaction_not_found");
  const genesisHash = await esplora(url, fetchImpl, "/block-height/0");
  if (String(genesisHash).toLowerCase() !== "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f") return fail("wrong_network");
  if (lower(tx.txid) !== lower(txHash) || !Array.isArray(tx.vin) || !Array.isArray(tx.vout)) return fail("invalid_transaction_response");
  if (!tx.status?.confirmed) return pending("confirmations_pending", { confirmations: 0, required_confirmations: minConfirmations });
  if (!Number.isSafeInteger(tx.status.block_height) || !/^[0-9a-f]{64}$/i.test(String(tx.status.block_hash || ""))) return fail("invalid_confirmation_data");
  const [tipHeight, canonicalHash] = await Promise.all([
    esplora(url, fetchImpl, "/blocks/tip/height"),
    esplora(url, fetchImpl, `/block-height/${tx.status.block_height}`),
  ]);
  if (canonicalHash !== tx.status.block_hash) return pending("transaction_not_canonical");
  const confirmations = Number(tipHeight) - tx.status.block_height + 1;
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) return pending("invalid_confirmation_depth");
  const senders = tx.vin.map((input) => input.prevout?.scriptpubkey_address).filter(Boolean);
  const addressMatches = (left, right) => String(left).startsWith("bc1") || String(right).startsWith("bc1")
    ? lower(left) === lower(right)
    : String(left) === String(right);
  if (!senders.some((candidate) => addressMatches(candidate, sender))) return fail("wrong_sender", { confirmations });
  const outputs = tx.vout.map((output, index) => ({ output, index }))
    .filter(({ output }) => addressMatches(output.scriptpubkey_address, recipient));
  if (!outputs.length) return fail("wrong_recipient", { confirmations });
  if (outputs.length !== 1) return fail("ambiguous_matching_outputs", { confirmations, matching_outputs: outputs.length });
  const { output, index } = outputs[0];
  if (!Number.isSafeInteger(output.value) || output.value <= 0) return fail("invalid_output_amount", { confirmations });
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(BigInt(output.value), expected, {
    network: "BITCOIN", asset: "BTC", tx_hash: lower(txHash), sender, recipient,
    token_contract: null, transfer_index: index, confirmations,
    block_hash: tx.status.block_hash.toLowerCase(), chain_id: 0, provider: "esplora",
  });
}

export { DEFAULT_PROVIDERS };
