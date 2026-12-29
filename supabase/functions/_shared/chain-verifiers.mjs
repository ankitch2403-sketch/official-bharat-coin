import { classifyRawAmount, validatePaymentSenderWallet, validateTxHash } from "./payment-methods.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const EVM_CHAIN_IDS = Object.freeze({ BSC: 56, ETHEREUM: 1 });
const DEFAULT_PROVIDERS = Object.freeze({
  BSC: "https://bsc-dataseed.binance.org",
  ETHEREUM: "https://ethereum-rpc.publicnode.com",
  TRON: "https://api.trongrid.io",
  BITCOIN: "https://blockstream.info/api",
});
const DEFAULT_TIMEOUT_MS = 10_000;
const BTC_MAINNET_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

const lower = (value) => String(value ?? "").toLowerCase();
const strip0x = (value) => String(value ?? "").replace(/^0x/i, "");
const isHex = (value) => /^0x[0-9a-f]+$/i.test(String(value ?? ""));
const isZeroPaddedAddressTopic = (value) => /^(?:0x)?0{24}[0-9a-f]{40}$/i.test(String(value ?? ""));
const isUint256Hex = (value) => /^(?:0x)?[0-9a-f]{1,64}$/i.test(String(value ?? ""));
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

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal?.timeout === "function" && timeoutMs > 0) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

async function jsonRpc(url, fetchImpl, method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: timeoutSignal(timeoutMs),
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body?.error || body?.result === undefined) throw new Error("RPC returned an error or no result");
  return body.result;
}

export async function verifyEvmPayment({
  network, asset, txHash, sender, recipient, tokenContract = null,
  expectedRaw, minConfirmations, providerUrl, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  asset = String(asset).toUpperCase();
  network = String(network).toUpperCase();
  const method = `${network}:${asset}`;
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
    jsonRpc(url, fetchImpl, "eth_chainId", [], timeoutMs),
    jsonRpc(url, fetchImpl, "eth_getTransactionReceipt", [txHash], timeoutMs),
    jsonRpc(url, fetchImpl, "eth_getTransactionByHash", [txHash], timeoutMs),
    jsonRpc(url, fetchImpl, "eth_blockNumber", [], timeoutMs),
  ]);
  const expectedChain = EVM_CHAIN_IDS[network];
  if (!isHex(chainHex)) throw new Error("RPC returned invalid chain ID");
  if (Number(BigInt(chainHex)) !== expectedChain) return fail("wrong_network", { expected_chain_id: expectedChain });
  if (!receipt || !transaction) return pending("transaction_not_found");
  if (lower(receipt.transactionHash) !== lower(txHash)) return fail("transaction_hash_mismatch");
  if (!transaction.hash || lower(transaction.hash) !== lower(txHash)) return fail("transaction_hash_mismatch");
  if (!/^0x[0-9a-f]{64}$/i.test(String(receipt.blockHash)) || !isHex(receipt.blockNumber)) return pending("invalid_receipt");
  if ((transaction.blockHash && lower(transaction.blockHash) !== lower(receipt.blockHash))
      || (transaction.blockNumber && lower(transaction.blockNumber) !== lower(receipt.blockNumber))) {
    return pending("receipt_not_canonical");
  }
  if (!isHex(latestHex)) throw new Error("RPC returned invalid latest block number");
  const block = await jsonRpc(url, fetchImpl, "eth_getBlockByNumber", [receipt.blockNumber, false], timeoutMs);
  if (!block || lower(block.hash) !== lower(receipt.blockHash)
      || (block.number && lower(block.number) !== lower(receipt.blockNumber))) {
    return pending("receipt_not_canonical");
  }
  const confirmations = Number(BigInt(latestHex) - BigInt(receipt.blockNumber) + 1n);
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) return pending("invalid_confirmation_depth");

  const evidenceBase = {
    network, asset, tx_hash: lower(txHash), sender: lower(sender), recipient: lower(recipient),
    token_contract: tokenContract ? lower(tokenContract) : null,
    confirmations, block_hash: lower(receipt.blockHash),
    chain_id: expectedChain, provider: "evm-json-rpc",
  };

  if (receipt.status === "0x0") return fail("transaction_failed", { ...evidenceBase, receipt_status: 0, conclusive: confirmations >= minConfirmations });
  if (receipt.status !== "0x1") return pending("invalid_receipt_status", { confirmations });

  if (lower(transaction.from) !== lower(sender)
      || (receipt.from && lower(receipt.from) !== lower(sender))) {
    return fail("wrong_sender", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  }

  let actual;
  let transferIndex = 0;
  if (native) {
    if (!transaction.to || lower(transaction.to) !== lower(recipient)) {
      return fail("wrong_recipient", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    }
    if (!isHex(transaction.value)) {
      return fail("invalid_native_amount", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    }
    actual = BigInt(transaction.value);
  } else {
    if (!transaction.to || lower(transaction.to) !== lower(tokenContract)) {
      return fail("wrong_token_contract", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    }
    const matches = (Array.isArray(receipt.logs) ? receipt.logs : []).filter((log) =>
      log && log.removed !== true
      && lower(log.address) === lower(tokenContract)
      && Array.isArray(log.topics) && log.topics.length === 3
      && lower(log.topics[0]) === TRANSFER_TOPIC
      && isZeroPaddedAddressTopic(log.topics[1])
      && isZeroPaddedAddressTopic(log.topics[2])
      && lower(`0x${strip0x(log.topics[1]).slice(-40)}`) === lower(sender)
      && lower(`0x${strip0x(log.topics[2]).slice(-40)}`) === lower(recipient)
      && isUint256Hex(log.data)
      && isHex(log.logIndex)
    );
    if (matches.length !== 1) {
      return fail(matches.length ? "ambiguous_matching_transfers" : "matching_transfer_not_found", {
        ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations,
      });
    }
    actual = BigInt(`0x${strip0x(matches[0].data)}`);
    transferIndex = Number(BigInt(matches[0].logIndex));
    if (!Number.isSafeInteger(transferIndex) || transferIndex < 0) return fail("invalid_transfer_index", { confirmations });
  }
  if (actual <= 0n) return fail("zero_amount", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(actual, expected, { ...evidenceBase, transfer_index: transferIndex });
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
  if (hex.length % 2 === 1) hex = `0${hex}`;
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

async function tronRequest(base, fetchImpl, path, body, apiKey = "", timeoutMs = DEFAULT_TIMEOUT_MS) {
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["TRON-PRO-API-KEY"] = apiKey;
  const response = await fetchImpl(`${base.replace(/\/$/, "")}${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
    signal: timeoutSignal(timeoutMs),
  });
  if (!response.ok) throw new Error(`TRON API HTTP ${response.status}`);
  return response.json();
}

export async function verifyTronPayment({
  asset, txHash, sender, recipient, tokenContract = null,
  expectedRaw, minConfirmations, providerUrl, apiKey = "", fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  asset = String(asset).toUpperCase();
  if (!new Set(["USDT", "TRX"]).has(asset)) return fail("unsupported_method");
  if (!validateTxHash("TRON", txHash)) return fail("invalid_transaction_hash");
  const expected = positiveRaw(expectedRaw, "expected amount");
  const native = asset === "TRX";
  if (native && tokenContract) return fail("unexpected_token_contract");
  if (!native && !tokenContract) return fail("invalid_token_contract_configuration");
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw new Error("Invalid confirmation requirement");
  const url = providerUrl || DEFAULT_PROVIDERS.TRON;
  const [senderHex, recipientHex] = await Promise.all([
    tronAddressHex(sender),
    tronAddressHex(recipient),
  ]);
  const contractHex = tokenContract ? await tronAddressHex(tokenContract) : null;
  const [tx, info, tip] = await Promise.all([
    tronRequest(url, fetchImpl, "/walletsolidity/gettransactionbyid", { value: txHash }, apiKey, timeoutMs),
    tronRequest(url, fetchImpl, "/walletsolidity/gettransactioninfobyid", { value: txHash }, apiKey, timeoutMs),
    tronRequest(url, fetchImpl, "/walletsolidity/getnowblock", {}, apiKey, timeoutMs),
  ]);
  if (!tx?.txID || !info?.id) return pending("transaction_not_solidified");
  if (lower(tx.txID) !== lower(txHash) || lower(info.id) !== lower(txHash)) return fail("transaction_hash_mismatch");
  if (!Number.isSafeInteger(info.blockNumber) || !Number.isSafeInteger(tip?.block_header?.raw_data?.number)) return pending("block_height_unavailable");
  const confirmations = tip.block_header.raw_data.number - info.blockNumber + 1;
  if (confirmations < 1) return pending("transaction_not_solidified");
  const block = await tronRequest(url, fetchImpl, "/walletsolidity/getblockbynum", { num: info.blockNumber }, apiKey, timeoutMs);
  if (!/^[0-9a-f]{64}$/i.test(String(block?.blockID || ""))) return pending("canonical_block_unavailable", { confirmations });
  if (info.blockHash && lower(block.blockID) !== lower(info.blockHash)) return pending("receipt_not_canonical", { confirmations });
  if (block.block_header?.raw_data?.number !== undefined
      && Number(block.block_header.raw_data.number) !== info.blockNumber) {
    return pending("receipt_not_canonical", { confirmations });
  }

  const evidenceBase = {
    network: "TRON", asset, tx_hash: lower(txHash), sender, recipient,
    token_contract: tokenContract, confirmations,
    block_hash: String(block.blockID).toLowerCase(), chain_id: 728126428, provider: "tron-solidified-api",
  };

  if (tx.ret?.some((entry) => entry.contractRet && entry.contractRet !== "SUCCESS")
      || info.result === "FAILED"
      || (info.receipt?.result && info.receipt.result !== "SUCCESS")) {
    return fail("transaction_failed", { ...evidenceBase, receipt_status: 0, conclusive: confirmations >= minConfirmations });
  }
  const tronHasSuccess = (Array.isArray(tx.ret) && tx.ret.some((entry) => entry?.contractRet === "SUCCESS"))
    || info.receipt?.result === "SUCCESS";
  if (!tronHasSuccess) {
    return pending("invalid_receipt_status", { confirmations });
  }

  const contracts = tx.raw_data?.contract;
  if (!Array.isArray(contracts) || contracts.length !== 1) {
    return fail("transaction_contract_missing", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  }
  const contract = contracts[0];
  let actual;
  let transferIndex = 0;
  if (native) {
    if (contract.type !== "TransferContract") return fail("wrong_asset_contract", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    const value = contract.parameter?.value;
    if (lower(value?.owner_address) !== senderHex) return fail("wrong_sender", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    if (lower(value?.to_address) !== recipientHex) return fail("wrong_recipient", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    if (!Number.isSafeInteger(value?.amount) || value.amount <= 0) return fail("invalid_native_amount", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    actual = BigInt(value.amount);
  } else {
    if (contract.type !== "TriggerSmartContract" || lower(contract.parameter?.value?.contract_address) !== contractHex) {
      return fail("wrong_token_contract", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    }
    if (lower(contract.parameter?.value?.owner_address) !== senderHex) {
      return fail("wrong_sender", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
    }
    const targetAddr20 = contractHex.slice(2);
    const logs = Array.isArray(info.log) ? info.log : [];
    const matches = logs.filter((log) => {
      if (!log || !Array.isArray(log.topics) || log.topics.length !== 3) return false;
      const logAddr = lower(strip0x(log.address)).replace(/^41(?=[0-9a-f]{40}$)/, "");
      const t0 = lower(strip0x(log.topics[0]));
      const t1 = strip0x(log.topics[1]);
      const t2 = strip0x(log.topics[2]);
      if (!isZeroPaddedAddressTopic(t1) || !isZeroPaddedAddressTopic(t2)) return false;
      const from = `41${lower(t1).slice(-40)}`;
      const to = `41${lower(t2).slice(-40)}`;
      return logAddr === targetAddr20
        && t0 === TRANSFER_TOPIC.slice(2)
        && from === senderHex && to === recipientHex
        && isUint256Hex(log.data);
    });
    if (matches.length !== 1) {
      return fail(matches.length ? "ambiguous_matching_transfers" : "matching_transfer_not_found", {
        ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations,
      });
    }
    actual = BigInt(`0x${strip0x(matches[0].data)}`);
    transferIndex = logs.indexOf(matches[0]);
  }
  if (actual <= 0n) return fail("zero_amount", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(actual, expected, { ...evidenceBase, transfer_index: transferIndex });
}

async function esplora(base, fetchImpl, path, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await fetchImpl(`${base.replace(/\/$/, "")}${path}`, {
    headers: { accept: "application/json" },
    signal: timeoutSignal(timeoutMs),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Bitcoin API HTTP ${response.status}`);
  if (path === "/blocks/tip/height" || path.startsWith("/block-height/")) return (await response.text()).trim();
  return response.json();
}

function btcAddressMatches(left, right) {
  if (!left || !right) return false;
  const a = String(left);
  const b = String(right);
  if (lower(a).startsWith("bc1") && lower(b).startsWith("bc1")) {
    return lower(a) === lower(b);
  }
  return a === b;
}

export async function verifyBitcoinPayment({
  txHash, sender, recipient, expectedRaw, minConfirmations,
  providerUrl, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!validateTxHash("BITCOIN", txHash)) return fail("invalid_transaction_hash");
  if (!validatePaymentSenderWallet("BITCOIN", sender) || !validatePaymentSenderWallet("BITCOIN", recipient)) {
    return fail("invalid_wallet");
  }
  const expected = positiveRaw(expectedRaw, "expected amount");
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw new Error("Invalid confirmation requirement");
  const url = providerUrl || DEFAULT_PROVIDERS.BITCOIN;
  const [tx, genesisHash] = await Promise.all([
    esplora(url, fetchImpl, `/tx/${txHash.toLowerCase()}`, timeoutMs),
    esplora(url, fetchImpl, "/block-height/0", timeoutMs),
  ]);
  if (String(genesisHash || "").toLowerCase() !== BTC_MAINNET_GENESIS) return fail("wrong_network");
  if (!tx) return pending("transaction_not_found");
  if (lower(tx.txid) !== lower(txHash) || !Array.isArray(tx.vin) || !Array.isArray(tx.vout)) return fail("invalid_transaction_response");
  if (!tx.status?.confirmed) return pending("confirmations_pending", { confirmations: 0, required_confirmations: minConfirmations });
  if (!Number.isSafeInteger(tx.status.block_height) || tx.status.block_height < 1 || !/^[0-9a-f]{64}$/i.test(String(tx.status.block_hash || ""))) return fail("invalid_confirmation_data");
  const [tipHeightRaw, canonicalHash] = await Promise.all([
    esplora(url, fetchImpl, "/blocks/tip/height", timeoutMs),
    esplora(url, fetchImpl, `/block-height/${tx.status.block_height}`, timeoutMs),
  ]);
  if (!/^\d+$/.test(String(tipHeightRaw || ""))) throw new Error("Bitcoin API returned invalid tip height");
  if (!canonicalHash || lower(canonicalHash) !== lower(tx.status.block_hash)) return pending("transaction_not_canonical");
  const confirmations = Number(tipHeightRaw) - tx.status.block_height + 1;
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) return pending("invalid_confirmation_depth");

  const evidenceBase = {
    network: "BITCOIN", asset: "BTC", tx_hash: lower(txHash), sender, recipient,
    token_contract: null, confirmations,
    block_hash: tx.status.block_hash.toLowerCase(), chain_id: 0, provider: "esplora",
  };

  const senders = tx.vin.map((input) => input?.prevout?.scriptpubkey_address).filter(Boolean);
  if (!senders.some((candidate) => btcAddressMatches(candidate, sender))) {
    if (tx.vin.some((input) => !input?.prevout?.scriptpubkey_address && !input?.is_coinbase)) {
      return pending("sender_data_unavailable", { confirmations });
    }
    return fail("wrong_sender", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  }
  const outputs = tx.vout.map((output, index) => ({ output, index }))
    .filter(({ output }) => btcAddressMatches(output?.scriptpubkey_address, recipient));
  if (!outputs.length) {
    return fail("wrong_recipient", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  }
  if (outputs.length !== 1) {
    return fail("ambiguous_matching_outputs", {
      ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations, matching_outputs: outputs.length,
    });
  }
  const { output, index } = outputs[0];
  if (!Number.isSafeInteger(output.value) || output.value <= 0) {
    return fail("invalid_output_amount", { ...evidenceBase, receipt_status: 1, conclusive: confirmations >= minConfirmations });
  }
  if (confirmations < minConfirmations) return pending("confirmations_pending", { confirmations, required_confirmations: minConfirmations });
  return classify(BigInt(output.value), expected, { ...evidenceBase, transfer_index: index });
}

export { DEFAULT_PROVIDERS };
