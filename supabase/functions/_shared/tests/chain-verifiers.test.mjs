import test from "node:test";
import assert from "node:assert/strict";
import { tronAddressHex, verifyBitcoinPayment, verifyEvmPayment, verifyTronPayment } from "../chain-verifiers.mjs";

const SENDER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x2222222222222222222222222222222222222222";
const CONTRACT = "0x3333333333333333333333333333333333333333";
const EVM_HASH = `0x${"a".repeat(64)}`;
const BLOCK_HASH = `0x${"b".repeat(64)}`;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topicAddress = (address) => `0x${address.slice(2).padStart(64, "0")}`;

function evmFetch({
  chainId = "0x38", status = "0x1", recipient = RECIPIENT, contract = CONTRACT,
  amount = "100", confirmations = 20, extraLogs = [], blockNumber = "0x64",
  blockHash = BLOCK_HASH, txHash = EVM_HASH, receiptTxHash = EVM_HASH,
} = {}) {
  const calls = [];
  const receipt = {
    transactionHash: receiptTxHash, status, blockHash: BLOCK_HASH, blockNumber: "0x64",
    from: SENDER,
    logs: [
      ...extraLogs,
      {
        address: contract,
        topics: [TRANSFER_TOPIC, topicAddress(SENDER), topicAddress(recipient)],
        data: `0x${BigInt(amount).toString(16)}`, logIndex: "0x2",
      },
    ],
  };
  const tx = { hash: txHash, from: SENDER, to: CONTRACT, value: "0x0" };
  const values = {
    eth_chainId: chainId,
    eth_getTransactionReceipt: receipt,
    eth_getTransactionByHash: tx,
    eth_blockNumber: `0x${(99 + confirmations).toString(16)}`,
    eth_getBlockByNumber: { hash: blockHash, number: blockNumber },
  };
  return {
    calls,
    fetchImpl: async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      calls.push([method, params]);
      return new Response(JSON.stringify({ result: values[method] }));
    },
  };
}

test("EVM provider mock verifies BSC USDT and tracks the matching log index", async () => {
  const mock = evmFetch();
  const result = await verifyEvmPayment({ network: "BSC", asset: "USDT", txHash: EVM_HASH, sender: SENDER, recipient: RECIPIENT, tokenContract: CONTRACT, expectedRaw: "100", minConfirmations: 15, providerUrl: "mock:", fetchImpl: mock.fetchImpl });
  assert.equal(result.status, "verified");
  assert.equal(result.transfer_index, 2);
  assert.equal(result.chain_id, 56);
});

test("EVM ignores removed logs and rejects malformed topic padding or mismatched block numbers", async () => {
  const removedLog = {
    address: CONTRACT,
    topics: [TRANSFER_TOPIC, topicAddress(SENDER), topicAddress(RECIPIENT)],
    data: "0x64", logIndex: "0x1", removed: true,
  };
  const base = { network: "BSC", asset: "USDT", txHash: EVM_HASH, sender: SENDER, recipient: RECIPIENT, tokenContract: CONTRACT, expectedRaw: "100", minConfirmations: 15, providerUrl: "mock:" };
  const okWithRemoved = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ extraLogs: [removedLog] }).fetchImpl });
  assert.equal(okWithRemoved.status, "verified");
  assert.equal(okWithRemoved.transfer_index, 2);

  const badBlock = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ blockNumber: "0x65" }).fetchImpl });
  assert.equal(badBlock.status, "pending_verification");
  assert.equal(badBlock.reason, "receipt_not_canonical");

  const badStatus = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ status: null }).fetchImpl });
  assert.equal(badStatus.status, "pending_verification");
  assert.equal(badStatus.reason, "invalid_receipt_status");

  const badTopicFetch = evmFetch({
    extraLogs: [{
      address: CONTRACT,
      topics: [TRANSFER_TOPIC, `0x${"f".repeat(24)}${SENDER.slice(2)}`, topicAddress(RECIPIENT)],
      data: "0x64", logIndex: "0x0",
    }],
  });
  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: badTopicFetch.fetchImpl })).status, "verified");

  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ txHash: `0x${"9".repeat(64)}` }).fetchImpl })).reason, "transaction_hash_mismatch");
  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ txHash: "" }).fetchImpl })).reason, "transaction_hash_mismatch");

  // Skewed RPC response where transaction.blockHash disagrees with receipt.blockHash must stay pending.
  const skewedFetch = async (_url, init) => {
    const { method } = JSON.parse(init.body);
    const result = method === "eth_chainId" ? "0x38"
      : method === "eth_getTransactionReceipt" ? { transactionHash: EVM_HASH, status: "0x1", blockHash: BLOCK_HASH, blockNumber: "0x64", from: SENDER, logs: [] }
      : method === "eth_getTransactionByHash" ? { hash: EVM_HASH, from: SENDER, to: CONTRACT, value: "0x0", blockHash: `0x${"1".repeat(64)}`, blockNumber: "0x64" }
      : method === "eth_blockNumber" ? "0x78"
      : { hash: BLOCK_HASH, number: "0x64" };
    return new Response(JSON.stringify({ result }));
  };
  const skewed = await verifyEvmPayment({ ...base, fetchImpl: skewedFetch });
  assert.equal(skewed.status, "pending_verification");
  assert.equal(skewed.reason, "receipt_not_canonical");
});

test("EVM provider mock verifies native BNB and ETH raw values", async () => {
  for (const [network, asset, chainId] of [["BSC", "BNB", "0x38"], ["ETHEREUM", "ETH", "0x1"]]) {
    const receipt = {
      transactionHash: EVM_HASH, status: "0x1", blockHash: BLOCK_HASH, blockNumber: "0x64", from: SENDER, logs: [],
    };
    const fetchImpl = async (_url, init) => {
      const { method } = JSON.parse(init.body);
      const result = method === "eth_chainId" ? chainId
        : method === "eth_getTransactionReceipt" ? receipt
        : method === "eth_getTransactionByHash" ? { hash: EVM_HASH, from: SENDER, to: RECIPIENT, value: "0x64" }
        : method === "eth_blockNumber" ? "0x78"
        : { hash: BLOCK_HASH, number: "0x64" };
      return new Response(JSON.stringify({ result }));
    };
    const result = await verifyEvmPayment({ network, asset, txHash: EVM_HASH, sender: SENDER, recipient: RECIPIENT, expectedRaw: "100", minConfirmations: 12, providerUrl: "mock:", fetchImpl });
    assert.equal(result.status, "verified");
    assert.equal(result.actual_amount_raw, "100");
    assert.equal(result.chain_id, Number(BigInt(chainId)));
  }
});

test("EVM checks reject wrong network, sender, recipient, contract and failed transactions", async () => {
  const base = { network: "BSC", asset: "USDT", txHash: EVM_HASH, sender: SENDER, recipient: RECIPIENT, tokenContract: CONTRACT, expectedRaw: "100", minConfirmations: 15, providerUrl: "mock:" };
  const wrongNet = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ chainId: "0x1" }).fetchImpl });
  assert.equal(wrongNet.reason, "wrong_network");
  assert.notEqual(wrongNet.conclusive, true);
  const wrongSender = await verifyEvmPayment({ ...base, sender: "0x4444444444444444444444444444444444444444", fetchImpl: evmFetch().fetchImpl });
  assert.equal(wrongSender.reason, "wrong_sender");
  assert.equal(wrongSender.conclusive, true);
  assert.equal((await verifyEvmPayment({ ...base, recipient: "0x4444444444444444444444444444444444444444", fetchImpl: evmFetch().fetchImpl })).reason, "matching_transfer_not_found");
  assert.equal((await verifyEvmPayment({ ...base, tokenContract: "0x4444444444444444444444444444444444444444", fetchImpl: evmFetch().fetchImpl })).reason, "wrong_token_contract");
  const failed = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ status: "0x0" }).fetchImpl });
  assert.equal(failed.reason, "transaction_failed");
  assert.equal(failed.receipt_status, 0);
  assert.equal(failed.conclusive, true);
  const failedUnconfirmed = await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ status: "0x0", confirmations: 2 }).fetchImpl });
  assert.equal(failedUnconfirmed.reason, "transaction_failed");
  assert.equal(failedUnconfirmed.conclusive, false);
});

test("EVM verifier returns pending, underpaid and overpaid without rounding", async () => {
  const base = { network: "BSC", asset: "USDT", txHash: EVM_HASH, sender: SENDER, recipient: RECIPIENT, tokenContract: CONTRACT, expectedRaw: "100", minConfirmations: 15, providerUrl: "mock:" };
  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ confirmations: 2 }).fetchImpl })).status, "pending_verification");
  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ amount: "99" }).fetchImpl })).status, "underpaid");
  assert.equal((await verifyEvmPayment({ ...base, fetchImpl: evmFetch({ amount: "101" }).fetchImpl })).status, "overpaid");
});

const TRON_SENDER = "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW";
const TRON_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const TRON_HASH = "c".repeat(64);
const TRON_BLOCK = "d".repeat(64);
const tronTopicAddress = (hex, withPrefix = false) => `${withPrefix ? "0x" : ""}${hex.slice(-40).padStart(64, "0")}`;

function tronFetch({
  asset = "USDT", amount = "100", confirmations = 25, contract = TRON_CONTRACT,
  withHexPrefix = false, ownerOverride = null, blockIdOverride = TRON_BLOCK,
} = {}) {
  const senderHexPromise = tronAddressHex(TRON_SENDER);
  return {
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      let body;
      if (path.endsWith("gettransactionbyid")) {
        const senderHex = ownerOverride ? await tronAddressHex(ownerOverride) : await senderHexPromise;
        body = { txID: TRON_HASH, raw_data: { contract: [{
          type: asset === "TRX" ? "TransferContract" : "TriggerSmartContract",
          parameter: { value: asset === "TRX"
            ? { owner_address: senderHex, to_address: await senderHexPromise, amount: Number(amount) }
            : { owner_address: senderHex, contract_address: await tronAddressHex(contract) } },
        }] } };
      } else if (path.endsWith("gettransactioninfobyid")) {
        const senderHex = await senderHexPromise;
        const hexAmt = BigInt(amount).toString(16).padStart(64, "0");
        body = { id: TRON_HASH, blockNumber: 100, receipt: { result: "SUCCESS" }, blockHash: TRON_BLOCK,
          log: asset === "TRX" ? [] : [{
            address: (await tronAddressHex(contract)).slice(2),
            topics: [
              withHexPrefix ? TRANSFER_TOPIC : TRANSFER_TOPIC.slice(2),
              tronTopicAddress(senderHex, withHexPrefix),
              tronTopicAddress(senderHex, withHexPrefix),
            ],
            data: withHexPrefix ? `0x${hexAmt}` : hexAmt,
          }] };
      } else if (path.endsWith("getnowblock")) {
        body = { block_header: { raw_data: { number: 99 + confirmations } } };
      } else if (path.endsWith("getblockbynum")) {
        body = { blockID: blockIdOverride, block_header: { raw_data: { number: 100 } } };
      } else throw new Error(`Unexpected TRON API path ${path}`);
      return new Response(JSON.stringify(body));
    },
  };
}

test("TRON provider mocks verify TRC20 (both unprefixed TronGrid and 0x-prefixed) and native TRX", async () => {
  for (const [asset, withHexPrefix] of [["USDT", false], ["USDT", true], ["TRX", false]]) {
    const result = await verifyTronPayment({
      asset, txHash: TRON_HASH, sender: TRON_SENDER, recipient: TRON_SENDER,
      tokenContract: asset === "USDT" ? TRON_CONTRACT : null,
      expectedRaw: "100", minConfirmations: 20, providerUrl: "https://tron.mock",
      fetchImpl: tronFetch({ asset, withHexPrefix }).fetchImpl,
    });
    assert.equal(result.status, "verified");
    assert.equal(result.chain_id, 728126428);
  }
});

test("TRON verifies address checksum, contract, owner_address, canonical block, finality and exact raw amount", async () => {
  const base = { asset: "USDT", txHash: TRON_HASH, sender: TRON_SENDER, recipient: TRON_SENDER, tokenContract: TRON_CONTRACT, expectedRaw: "100", minConfirmations: 20, providerUrl: "https://tron.mock" };
  assert.equal((await verifyTronPayment({ ...base, tokenContract: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", fetchImpl: tronFetch().fetchImpl })).reason, "wrong_token_contract");
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: tronFetch({ ownerOverride: TRON_CONTRACT }).fetchImpl })).reason, "wrong_sender");
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: tronFetch({ blockIdOverride: "1".repeat(64) }).fetchImpl })).reason, "receipt_not_canonical");
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: tronFetch({ confirmations: 3 }).fetchImpl })).status, "pending_verification");
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: tronFetch({ amount: "99" }).fetchImpl })).status, "underpaid");
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: tronFetch({ amount: "101" }).fetchImpl })).status, "overpaid");
  await assert.rejects(() => verifyTronPayment({ ...base, sender: `${TRON_SENDER.slice(0, -1)}A`, fetchImpl: tronFetch().fetchImpl }), /checksum|Base58/);
  const multiContractFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("gettransactionbyid")) {
      const senderHex = await tronAddressHex(TRON_SENDER);
      return new Response(JSON.stringify({
        txID: TRON_HASH,
        raw_data: { contract: [
          { type: "TriggerSmartContract", parameter: { value: { owner_address: senderHex, contract_address: await tronAddressHex(TRON_CONTRACT) } } },
          { type: "TransferContract", parameter: { value: { owner_address: senderHex, to_address: senderHex, amount: 1 } } },
        ] },
      }));
    }
    return tronFetch().fetchImpl(url);
  };
  assert.equal((await verifyTronPayment({ ...base, fetchImpl: multiContractFetch })).reason, "transaction_contract_missing");

  // Missing success status in both tx.ret and info.receipt.result must fail closed as pending.
  const missingStatusFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("gettransactioninfobyid")) {
      const senderHex = await tronAddressHex(TRON_SENDER);
      return new Response(JSON.stringify({
        id: TRON_HASH, blockNumber: 100, blockHash: TRON_BLOCK,
        log: [{
          address: (await tronAddressHex(TRON_CONTRACT)).slice(2),
          topics: [TRANSFER_TOPIC.slice(2), tronTopicAddress(senderHex), tronTopicAddress(senderHex)],
          data: BigInt(100).toString(16).padStart(64, "0"),
        }],
      }));
    }
    return tronFetch().fetchImpl(url);
  };
  const noStatus = await verifyTronPayment({ ...base, fetchImpl: missingStatusFetch });
  assert.equal(noStatus.status, "pending_verification");
  assert.equal(noStatus.reason, "invalid_receipt_status");
});

const BTC_SENDER = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const BTC_RECIPIENT = "bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt";
const BTC_HASH = "e".repeat(64);
const BTC_BLOCK = "f".repeat(64);
const BTC_GENESIS = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

function bitcoinFetch({
  confirmed = true, outputs = null, confirmations = 5,
  sender = BTC_SENDER, recipient = BTC_RECIPIENT, genesisHash = BTC_GENESIS,
  canonicalHash = BTC_BLOCK, withNewlines = false,
} = {}) {
  const nl = withNewlines ? "\n" : "";
  const tx = {
    txid: BTC_HASH,
    status: { confirmed, block_height: 100, block_hash: BTC_BLOCK },
    vin: [{ prevout: { scriptpubkey_address: sender } }],
    vout: outputs || [
      { scriptpubkey_type: "op_return", value: 0 },
      { scriptpubkey_address: "bc1qotheroutput000000000000000000000000000", value: 12 },
      { scriptpubkey_address: recipient, value: 100 },
    ],
  };
  return async (url) => {
    const path = new URL(url).pathname;
    const body = path === `/tx/${BTC_HASH}` ? tx
      : path === "/blocks/tip/height" ? `${99 + confirmations}${nl}`
      : path === "/block-height/0" ? `${genesisHash}${nl}`
      : path === "/block-height/100" ? `${canonicalHash}${nl}`
      : null;
    if (body === null) return new Response("not found", { status: 404 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  };
}

test("Bitcoin provider mock selects the exact receiving output among multiple outputs and handles trailing newlines", async () => {
  const result = await verifyBitcoinPayment({
    txHash: BTC_HASH, sender: BTC_SENDER, recipient: BTC_RECIPIENT,
    expectedRaw: "100", minConfirmations: 3, providerUrl: "https://btc.mock",
    fetchImpl: bitcoinFetch({ withNewlines: true }),
  });
  assert.equal(result.status, "verified");
  assert.equal(result.transfer_index, 2);
});

test("Bitcoin rejects invalid wallet syntax, ambiguous outputs, wrong sender, noncanonical and immature transactions", async () => {
  const base = { txHash: BTC_HASH, sender: BTC_SENDER, recipient: BTC_RECIPIENT, expectedRaw: "100", minConfirmations: 3, providerUrl: "https://btc.mock" };
  assert.equal((await verifyBitcoinPayment({ ...base, sender: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", fetchImpl: bitcoinFetch() })).reason, "invalid_wallet");
  assert.equal((await verifyBitcoinPayment({ ...base, fetchImpl: bitcoinFetch({ outputs: [{ scriptpubkey_address: BTC_RECIPIENT, value: 50 }, { scriptpubkey_address: BTC_RECIPIENT, value: 50 }] }) })).reason, "ambiguous_matching_outputs");
  assert.equal((await verifyBitcoinPayment({ ...base, sender: "bc1q99999999999999999999999999999999999999", fetchImpl: bitcoinFetch() })).reason, "wrong_sender");
  assert.equal((await verifyBitcoinPayment({ ...base, fetchImpl: bitcoinFetch({ canonicalHash: "0".repeat(64) }) })).reason, "transaction_not_canonical");
  assert.equal((await verifyBitcoinPayment({ ...base, fetchImpl: bitcoinFetch({ confirmed: false }) })).status, "pending_verification");
  assert.equal((await verifyBitcoinPayment({ ...base, fetchImpl: bitcoinFetch({ confirmations: 1 }) })).status, "pending_verification");
  assert.equal((await verifyBitcoinPayment({ ...base, fetchImpl: bitcoinFetch({ genesisHash: "1".repeat(64) }) })).reason, "wrong_network");
  assert.equal((await verifyBitcoinPayment({ ...base, expectedRaw: "101", fetchImpl: bitcoinFetch() })).status, "underpaid");
  assert.equal((await verifyBitcoinPayment({ ...base, expectedRaw: "99", fetchImpl: bitcoinFetch() })).status, "overpaid");

  // Incomplete Esplora vin prevout data must stay pending instead of conclusively rejecting.
  const missingPrevoutFetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === `/tx/${BTC_HASH}`) {
      return new Response(JSON.stringify({
        txid: BTC_HASH,
        status: { confirmed: true, block_height: 100, block_hash: BTC_BLOCK },
        vin: [{ txid: "1".repeat(64), vout: 0 }],
        vout: [{ scriptpubkey_address: BTC_RECIPIENT, value: 100 }],
      }));
    }
    return bitcoinFetch()(url);
  };
  const noPrevout = await verifyBitcoinPayment({ ...base, fetchImpl: missingPrevoutFetch });
  assert.equal(noPrevout.status, "pending_verification");
  assert.equal(noPrevout.reason, "sender_data_unavailable");
});
