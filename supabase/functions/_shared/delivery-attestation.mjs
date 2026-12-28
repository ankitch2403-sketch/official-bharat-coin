const HEX_32_BYTE_KEY = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function bytesToHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Fixed-order, restricted-character message shared with the SQL verifier. */
export function canonicalDeliveryAttestation(value) {
  if (!value || !UUID.test(String(value.attestation_id)) || !UUID.test(String(value.delivery_id))) {
    throw new Error('Invalid attestation identifier');
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(value.key_id))) throw new Error('Invalid attestation key id');
  if (!['confirmed', 'failed'].includes(value.outcome)) throw new Error('Invalid attestation outcome');
  if (!/^0x[0-9a-f]{64}$/i.test(String(value.tx_hash)) || !/^0x[0-9a-f]{64}$/i.test(String(value.block_hash))) {
    throw new Error('Invalid attestation transaction or block hash');
  }
  for (const field of ['contract', 'treasury', 'destination']) {
    if (!/^0x[0-9a-f]{40}$/i.test(String(value[field]))) throw new Error(`Invalid attestation ${field}`);
  }
  if (!/^[0-9]+$/.test(String(value.amount_raw))) throw new Error('Invalid raw token amount');
  if (!['SUCCESS', 'REVERTED', 'INVALID_TRANSFER'].includes(value.result_code)) throw new Error('Invalid attestation result');
  for (const field of ['chain_id', 'receipt_status', 'confirmations', 'issued_at', 'expires_at']) {
    if (!Number.isSafeInteger(Number(value[field])) || Number(value[field]) < 0) throw new Error(`Invalid attestation ${field}`);
  }
  return [
    'bhrt-delivery-attestation-v1', String(value.key_id), String(value.attestation_id),
    String(value.outcome), String(value.delivery_id), String(value.tx_hash).toLowerCase(),
    String(value.chain_id), String(value.contract).toLowerCase(), String(value.treasury).toLowerCase(),
    String(value.destination).toLowerCase(), String(value.amount_raw), String(value.receipt_status),
    String(value.result_code), String(value.confirmations), String(value.block_hash).toLowerCase(),
    String(value.issued_at), String(value.expires_at),
  ].join('|');
}

export async function signDeliveryAttestation(value, keyHex, cryptoApi = globalThis.crypto) {
  if (!HEX_32_BYTE_KEY.test(String(keyHex))) throw new Error('Delivery attestation key must be 32 bytes of hex');
  if (!cryptoApi?.subtle || typeof cryptoApi.randomUUID !== 'function') throw new Error('Web Crypto is unavailable');
  const keyBytes = Uint8Array.from(String(keyHex).match(/../g), (pair) => Number.parseInt(pair, 16));
  const key = await cryptoApi.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await cryptoApi.subtle.sign('HMAC', key, new TextEncoder().encode(canonicalDeliveryAttestation(value)));
  return bytesToHex(signature);
}

/** Payment evidence uses a separate domain tag to prevent cross-protocol reuse. */
export function canonicalPaymentAttestation(value) {
  if (!value || !UUID.test(String(value.attestation_id)) || !UUID.test(String(value.payment_id))) {
    throw new Error('Invalid payment attestation identifier');
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(value.key_id))) throw new Error('Invalid attestation key id');
  if (!/^(?:0x)?[0-9a-f]{64}$/i.test(String(value.tx_hash)) || !/^(?:0x)?[0-9a-f]{64}$/i.test(String(value.block_hash))) {
    throw new Error('Invalid payment transaction or block hash');
  }
  if (String(value.token_contract) !== 'native'
      && !/^0x[0-9a-f]{40}$/i.test(String(value.token_contract))
      && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(String(value.token_contract))) {
    throw new Error('Invalid payment token contract');
  }
  for (const field of ['sender', 'recipient']) {
    const address = String(value[field]);
    if (!/^0x[0-9a-f]{40}$/i.test(address)
        && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)
        && !/^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/i.test(address)) {
      throw new Error(`Invalid payment ${field}`);
    }
  }
  if (!/^[0-9]+$/.test(String(value.amount_raw))) throw new Error('Invalid raw payment amount');
  if (!['EXACT', 'UNDERPAID', 'OVERPAID'].includes(value.result_code)) throw new Error('Invalid payment attestation result');
  for (const field of ['chain_id', 'transfer_index', 'receipt_status', 'confirmations', 'issued_at', 'expires_at']) {
    if (!Number.isSafeInteger(Number(value[field])) || Number(value[field]) < 0) throw new Error(`Invalid payment attestation ${field}`);
  }
  return [
    'bhrt-payment-attestation-v1', String(value.key_id), String(value.attestation_id),
    String(value.payment_id), String(value.tx_hash).toLowerCase(), String(value.chain_id),
    String(value.token_contract).toLowerCase(), String(value.sender).toLowerCase(),
    String(value.recipient).toLowerCase(), String(value.amount_raw), String(value.transfer_index),
    String(value.receipt_status), String(value.result_code), String(value.confirmations),
    String(value.block_hash).toLowerCase(), String(value.issued_at), String(value.expires_at),
  ].join('|');
}

export async function signPaymentAttestation(value, keyHex, cryptoApi = globalThis.crypto) {
  if (!HEX_32_BYTE_KEY.test(String(keyHex))) throw new Error('Payment attestation key must be 32 bytes of hex');
  if (!cryptoApi?.subtle) throw new Error('Web Crypto is unavailable');
  const keyBytes = Uint8Array.from(String(keyHex).match(/../g), (pair) => Number.parseInt(pair, 16));
  const key = await cryptoApi.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await cryptoApi.subtle.sign('HMAC', key, new TextEncoder().encode(canonicalPaymentAttestation(value)));
  return bytesToHex(signature);
}

const REJECTION_REASONS = new Set([
  'transaction_failed', 'wrong_sender', 'wrong_recipient', 'wrong_token_contract',
  'wrong_asset_contract', 'matching_transfer_not_found', 'ambiguous_matching_transfers',
  'ambiguous_matching_outputs', 'zero_amount', 'transaction_contract_missing',
  'invalid_native_amount', 'invalid_output_amount',
]);

/** Separate domain tag for conclusive on-chain payment rejections. */
export function canonicalPaymentRejectionAttestation(value) {
  if (!value || !UUID.test(String(value.attestation_id)) || !UUID.test(String(value.payment_id))) {
    throw new Error('Invalid payment rejection identifier');
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(value.key_id))) throw new Error('Invalid attestation key id');
  if (!/^(?:0x)?[0-9a-f]{64}$/i.test(String(value.tx_hash)) || !/^(?:0x)?[0-9a-f]{64}$/i.test(String(value.block_hash))) {
    throw new Error('Invalid payment transaction or block hash');
  }
  if (String(value.token_contract) !== 'native'
      && !/^0x[0-9a-f]{40}$/i.test(String(value.token_contract))
      && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(String(value.token_contract))) {
    throw new Error('Invalid payment token contract');
  }
  for (const field of ['sender', 'recipient']) {
    const address = String(value[field]);
    if (!/^0x[0-9a-f]{40}$/i.test(address)
        && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)
        && !/^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/i.test(address)) {
      throw new Error(`Invalid payment ${field}`);
    }
  }
  if (!REJECTION_REASONS.has(value.reason_code)) throw new Error('Invalid payment rejection reason');
  if (![0, 1].includes(Number(value.receipt_status))) throw new Error('Invalid receipt status');
  for (const field of ['chain_id', 'confirmations', 'issued_at', 'expires_at']) {
    if (!Number.isSafeInteger(Number(value[field])) || Number(value[field]) < 0) throw new Error(`Invalid payment rejection ${field}`);
  }
  return [
    'bhrt-payment-rejection-v1', String(value.key_id), String(value.attestation_id),
    String(value.payment_id), String(value.tx_hash).toLowerCase(), String(value.chain_id),
    String(value.token_contract).toLowerCase(), String(value.sender).toLowerCase(),
    String(value.recipient).toLowerCase(), String(value.receipt_status),
    String(value.reason_code), String(value.confirmations),
    String(value.block_hash).toLowerCase(), String(value.issued_at), String(value.expires_at),
  ].join('|');
}

export async function signPaymentRejectionAttestation(value, keyHex, cryptoApi = globalThis.crypto) {
  if (!HEX_32_BYTE_KEY.test(String(keyHex))) throw new Error('Payment attestation key must be 32 bytes of hex');
  if (!cryptoApi?.subtle) throw new Error('Web Crypto is unavailable');
  const keyBytes = Uint8Array.from(String(keyHex).match(/../g), (pair) => Number.parseInt(pair, 16));
  const key = await cryptoApi.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await cryptoApi.subtle.sign('HMAC', key, new TextEncoder().encode(canonicalPaymentRejectionAttestation(value)));
  return bytesToHex(signature);
}
