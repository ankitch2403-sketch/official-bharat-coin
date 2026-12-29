import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  signDeliveryAttestation,
  signPaymentAttestation,
  signPaymentRejectionAttestation,
} from "../supabase/functions/_shared/delivery-attestation.mjs";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const PG_BIN = (() => {
  for (const candidate of [
    "/usr/lib/postgresql/16/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/15/bin",
  ]) {
    if (existsSync(path.join(candidate, "initdb"))) return candidate;
  }
  return "";
})();

const ADMIN_UID = "c2f71401-e795-4a07-945e-61555b8b8ae3";
const HMAC_KEY_ID = "staging-key-1";
const HMAC_KEY_HEX = "ab".repeat(32);

if (!PG_BIN) {
  console.error("PostgreSQL binaries not found in /usr/lib/postgresql/{15,16,17}/bin");
  process.exit(1);
}

const dataDir = mkdtempSync(path.join(tmpdir(), "bhrt-pg-staging-"));
const sockDir = mkdtempSync(path.join(tmpdir(), "bhrt-pg-sock-"));
const dbName = "bhrt_staging";
const pgEnv = { ...process.env, LC_ALL: "C.UTF-8" };

function pgExec(cmd, args, opts = {}) {
  return execFileSync(path.join(PG_BIN, cmd), args, {
    env: pgEnv,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    ...opts,
  });
}

function psql(sql, { role = null, uid = null, expectFail = false } = {}) {
  const prefix = role || uid
    ? `SET LOCAL request.jwt.claims = '${JSON.stringify({ ...(role ? { role } : {}), ...(uid ? { sub: uid } : {}) })}';\n`
    : "";
  const fullSql = `BEGIN;\n${prefix}${sql}\nCOMMIT;`;
  try {
    const out = pgExec("psql", [
      "-h", sockDir, "-p", "54399", "-d", dbName, "-U", "postgres",
      "-v", "ON_ERROR_STOP=1", "-q", "-t", "-A",
    ], { input: fullSql });
    if (expectFail) throw new Error(`Expected SQL failure, but succeeded: ${sql.slice(0, 120)}`);
    return out.trim();
  } catch (err) {
    if (expectFail) return (err.stderr || err.message || "").toString();
    const detail = (err.stderr || err.stdout || err.message || "").toString();
    throw new Error(`psql failed:\n${detail}\n--- SQL ---\n${sql.slice(0, 600)}`);
  }
}

function psqlFile(filePath) {
  try {
    return pgExec("psql", [
      "-h", sockDir, "-p", "54399", "-d", dbName, "-U", "postgres",
      "-v", "ON_ERROR_STOP=1", "-f", filePath,
    ]);
  } catch (err) {
    throw new Error(`Migration failed (${path.basename(filePath)}):\n${err.stderr || err.stdout || err.message}`);
  }
}

function psqlJson(sql, opts = {}) {
  const raw = psql(sql, opts);
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l && l !== "BEGIN" && l !== "COMMIT" && l !== "SET");
  const last = lines.at(-1);
  return JSON.parse(last);
}

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

try {
  // 1. Initialize isolated PostgreSQL cluster (no root needed, unix socket only).
  pgExec("initdb", ["-D", dataDir, "-U", "postgres", "--auth=trust", "--encoding=UTF8", "--no-locale"]);
  writeFileSync(
    path.join(dataDir, "postgresql.conf"),
    readFileSync(path.join(dataDir, "postgresql.conf"), "utf8") +
      `\nlisten_addresses = ''\nunix_socket_directories = '${sockDir}'\nport = 54399\nfsync = off\n`,
  );
  pgExec("pg_ctl", ["-D", dataDir, "-l", path.join(dataDir, "pg.log"), "-w", "start"]);
  pgExec("createdb", ["-h", sockDir, "-p", "54399", "-U", "postgres", dbName]);

  // 2. Bootstrap Supabase-compatible roles, schemas, extensions, and base tables.
  const bootstrapSql = `
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA IF NOT EXISTS extensions;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
    GRANT USAGE ON SCHEMA extensions TO PUBLIC;

    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'role', '');
    $$;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'sub', '')::uuid;
    $$;

    -- Exact base tables from before-final-full-backup.sql
    CREATE TABLE public.admin_reviews (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      payment_id uuid NOT NULL,
      decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
      admin_id uuid,
      note text,
      created_at timestamptz DEFAULT now() NOT NULL
    );
    CREATE TABLE public.bhrt_allocations (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      payment_id uuid NOT NULL UNIQUE,
      buyer_wallet text NOT NULL,
      bhrt_amount_raw numeric(78,0) NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      order_id uuid
    );
    CREATE TABLE public.crypto_payments (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      buyer_wallet text NOT NULL,
      network text NOT NULL CHECK (network IN ('TRON', 'BITCOIN', 'ETHEREUM', 'BSC')),
      asset text NOT NULL CHECK (asset IN ('USDT', 'TRX', 'BTC', 'ETH', 'BNB')),
      tx_hash text NOT NULL,
      transfer_index integer DEFAULT 0 NOT NULL,
      received_amount_raw numeric(78,0) NOT NULL,
      receiving_address text NOT NULL,
      confirmations integer DEFAULT 0 NOT NULL,
      status text DEFAULT 'pending_verification' NOT NULL CHECK (status IN ('pending_verification', 'verified', 'rejected', 'approved', 'delivery_pending', 'delivered')),
      verification_note text,
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL,
      order_id uuid,
      expected_amount_raw numeric(78,0),
      UNIQUE (network, tx_hash, transfer_index)
    );
    CREATE TABLE public.payment_network_config (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      network text NOT NULL CHECK (network IN ('TRON', 'BITCOIN', 'ETHEREUM', 'BSC')),
      asset text NOT NULL CHECK (asset IN ('USDT', 'TRX', 'BTC', 'ETH', 'BNB')),
      receiving_address text,
      token_contract text,
      decimals integer,
      min_confirmations integer,
      enabled boolean DEFAULT false NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      UNIQUE (network, asset)
    );
    CREATE TABLE public.purchase_orders (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      buyer_wallet text NOT NULL,
      bhrt_quantity numeric(78,18) NOT NULL CHECK (bhrt_quantity > 0),
      base_price_usdt_per_1000 numeric(18,9) DEFAULT 0.003 NOT NULL,
      subtotal_usdt numeric(30,12) NOT NULL CHECK (subtotal_usdt > 0),
      bonus_percent numeric(5,2) DEFAULT 0 NOT NULL CHECK (bonus_percent IN (0, 5, 10)),
      bonus_bhrt numeric(78,18) DEFAULT 0 NOT NULL,
      total_bhrt numeric(78,18) NOT NULL,
      payment_network text NOT NULL CHECK (payment_network IN ('TRON', 'BITCOIN', 'ETHEREUM', 'BSC')),
      payment_asset text NOT NULL CHECK (payment_asset IN ('USDT', 'TRX', 'BTC', 'ETH', 'BNB')),
      expected_payment_amount numeric(78,18) NOT NULL,
      expected_payment_amount_raw numeric(78,0) NOT NULL,
      asset_to_usdt_rate numeric(30,12),
      receiving_address_snapshot text NOT NULL,
      quote_expires_at timestamptz NOT NULL,
      status text DEFAULT 'pending_payment' NOT NULL CHECK (status IN ('pending_payment', 'payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'rejected', 'expired', 'delivery_pending', 'delivered')),
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL
    );
    CREATE TABLE public.token_deliveries (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      allocation_id uuid NOT NULL UNIQUE,
      network text DEFAULT 'BSC' NOT NULL,
      destination_wallet text NOT NULL,
      tx_hash text UNIQUE,
      status text DEFAULT 'pending' NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
      created_at timestamptz DEFAULT now() NOT NULL
    );
    CREATE UNIQUE INDEX bhrt_allocations_one_per_order ON public.bhrt_allocations (order_id) WHERE order_id IS NOT NULL;
    ALTER TABLE public.admin_reviews ADD FOREIGN KEY (payment_id) REFERENCES public.crypto_payments(id);
    ALTER TABLE public.bhrt_allocations ADD FOREIGN KEY (order_id) REFERENCES public.purchase_orders(id);
    ALTER TABLE public.bhrt_allocations ADD FOREIGN KEY (payment_id) REFERENCES public.crypto_payments(id);
    ALTER TABLE public.crypto_payments ADD FOREIGN KEY (order_id) REFERENCES public.purchase_orders(id);
    ALTER TABLE public.token_deliveries ADD FOREIGN KEY (allocation_id) REFERENCES public.bhrt_allocations(id);
    ALTER TABLE public.admin_reviews ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.bhrt_allocations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.crypto_payments ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.payment_network_config ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.token_deliveries ENABLE ROW LEVEL SECURITY;

    -- Legacy function stub revoked by 20261219143000
    CREATE FUNCTION public.finalize_bhrt_payment_verification(uuid, integer, numeric, integer, text, text, text)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN '{}'::jsonb; END; $$;

    -- Exact production payment_network_config rows (all disabled)
    INSERT INTO public.payment_network_config (id, network, asset, receiving_address, token_contract, decimals, min_confirmations, enabled) VALUES
      ('fce18c3c-81b6-417a-92a6-ba9dbcd40370', 'BITCOIN', 'BTC', 'bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt', NULL, 8, 3, false),
      ('eabc744f-762e-43ab-8625-4ec39f116cca', 'ETHEREUM', 'ETH', '0xA840bcA1db5338e4570B31353A1B0f2bD221531A', NULL, 18, 12, false),
      ('c6515300-605c-43ca-ae9f-5fe91d140d94', 'BSC', 'BNB', '0xA840bcA1db5338e4570B31353A1B0f2bD221531A', NULL, 18, 15, false),
      ('6b239eee-8ed0-4ef9-b169-ebd3c855fedd', 'TRON', 'USDT', 'TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 6, 20, false),
      ('269bede2-5d78-4487-b4d2-c5c52935f721', 'BSC', 'USDT', '0xA840bcA1db5338e4570B31353A1B0f2bD221531A', '0x55d398326f99059fF775485246999027B3197955', 18, 15, false),
      ('5994d4aa-bfa0-4df8-9f45-0ebd70d3132c', 'TRON', 'TRX', 'TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW', NULL, 6, 20, false);
  `;
  psql(bootstrapSql);

  // 3. Execute ALL migrations in exact order.
  const migrations = [
    "supabase/migrations/20261219143000_bhrt_presale_atomic_workflows.sql",
    "supabase/migrations/20261227000100_bhrt_multichain_checkout.sql",
    "supabase/migrations/20261228000100_bhrt_multichain_verification.sql",
    "supabase/migrations/20261228000200_bhrt_multichain_fixes.sql",
    "supabase/migrations/20261228000300_bhrt_launch_hardening.sql",
  ];
  await check("all migrations execute cleanly in exact order on PostgreSQL 16", () => {
    for (const rel of migrations) psqlFile(path.join(ROOT, rel));
  });

  await check("all 6 payment methods remain disabled after migrations and direct table grants are revoked", () => {
    const enabledCount = psql("SELECT count(*) FROM public.payment_network_config WHERE enabled = true;");
    assert.equal(enabledCount.split("\n").at(-1), "0");
    const privs = psql(`
      SELECT count(*) FROM information_schema.role_table_grants
      WHERE table_schema = 'public'
        AND table_name IN ('admin_reviews','bhrt_allocations','crypto_payments','payment_network_config','purchase_orders','token_deliveries')
        AND grantee IN ('anon','authenticated','service_role');
    `);
    assert.equal(privs.split("\n").at(-1), "0");
    // Verify least-privilege function grants
    const adminCanExecService = psql(`
      SELECT has_function_privilege('service_role', 'public.admin_review_bhrt_multichain_payment(uuid,text,text)', 'EXECUTE');
    `);
    assert.equal(adminCanExecService.split("\n").at(-1), "f");
    const deliveryCtxAuth = psql(`
      SELECT has_function_privilege('authenticated', 'public.admin_get_bhrt_delivery_context(uuid)', 'EXECUTE');
    `);
    assert.equal(deliveryCtxAuth.split("\n").at(-1), "t");
    const deliveryCtxService = psql(`
      SELECT has_function_privilege('service_role', 'public.admin_get_bhrt_delivery_context(uuid)', 'EXECUTE');
    `);
    assert.equal(deliveryCtxService.split("\n").at(-1), "f");
    const anonCanExecOrder = psql(`
      SELECT has_function_privilege('anon', 'public.create_bhrt_multichain_order_checkout(text,text,numeric,text,text,numeric,timestamptz,text)', 'EXECUTE');
    `);
    assert.equal(anonCanExecOrder.split("\n").at(-1), "f");
    const anonCanExecAdminDash = psql(`
      SELECT has_function_privilege('anon', 'public.admin_get_presale_dashboard()', 'EXECUTE');
    `);
    assert.equal(anonCanExecAdminDash.split("\n").at(-1), "f");
    // Disabled method must reject order creation
    const err = psql(`
      SELECT public.create_bhrt_multichain_order_checkout(
        '0x1111111111111111111111111111111111111111',
        '0x2222222222222222222222222222222222222222',
        1000, 'BSC', 'USDT', 1
      );
    `, { role: "service_role", expectFail: true });
    assert.match(err, /Payment method unavailable/);
  });

  // Insert staging HMAC key and enable methods strictly inside this disposable local staging DB.
  psql(`
    INSERT INTO bhrt_private.delivery_attestation_keys (key_id, key_material, active)
    VALUES ('${HMAC_KEY_ID}', decode('${HMAC_KEY_HEX}', 'hex'), true);
    UPDATE public.payment_network_config SET enabled = true;
  `);

  const nowSec = Math.floor(Date.now() / 1000);
  const bhrtDest = "0x1111111111111111111111111111111111111111";
  const treasuryEvm = "0xA840bcA1db5338e4570B31353A1B0f2bD221531A";
  const bhrtContract = "0x8e5d54b988062f962bb6e353044df73c91cb088f";

  const methods = [
    { network: "BSC", asset: "USDT", chainId: 56, contract: "0x55d398326f99059fF775485246999027B3197955", recipient: treasuryEvm, sender: "0x2222222222222222222222222222222222222222", rate: "1", decimals: 18, minConf: 15, tx: (n) => `0x${n.toString(16).padStart(64, "0")}`, block: (n) => `0x${(n + 900).toString(16).padStart(64, "0")}`, qty: "400000", expectedBonusPct: 10 },
    { network: "BSC", asset: "BNB", chainId: 56, contract: "native", recipient: treasuryEvm, sender: "0x2222222222222222222222222222222222222222", rate: "458.992144802248974441", decimals: 18, minConf: 15, tx: (n) => `0x${n.toString(16).padStart(64, "0")}`, block: (n) => `0x${(n + 900).toString(16).padStart(64, "0")}`, qty: "200000", expectedBonusPct: 5 },
    { network: "TRON", asset: "USDT", chainId: 728126428, contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", recipient: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", sender: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", rate: "1", decimals: 6, minConf: 20, tx: (n) => n.toString(16).padStart(64, "0"), block: (n) => (n + 900).toString(16).padStart(64, "0"), qty: "100000", expectedBonusPct: 0 },
    { network: "TRON", asset: "TRX", chainId: 728126428, contract: "native", recipient: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", sender: "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", rate: "0.284017089483602562", decimals: 6, minConf: 20, tx: (n) => n.toString(16).padStart(64, "0"), block: (n) => (n + 900).toString(16).padStart(64, "0"), qty: "1000", expectedBonusPct: 0 },
    { network: "ETHEREUM", asset: "ETH", chainId: 1, contract: "native", recipient: treasuryEvm, sender: "0x2222222222222222222222222222222222222222", rate: "1543.457788194885764868", decimals: 18, minConf: 12, tx: (n) => `0x${n.toString(16).padStart(64, "0")}`, block: (n) => `0x${(n + 900).toString(16).padStart(64, "0")}`, qty: "10000", expectedBonusPct: 0 },
    { network: "BITCOIN", asset: "BTC", chainId: 0, contract: "native", recipient: "bc1q8zduf88qyazy27rnza6ktjngx7pepjcujh7gmt", sender: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", rate: "48538.296716109010008897", decimals: 8, minConf: 3, tx: (n) => n.toString(16).padStart(64, "0"), block: (n) => (n + 900).toString(16).padStart(64, "0"), qty: "100000", expectedBonusPct: 0 },
  ];

  // 4. Full happy-path lifecycle for ALL SIX payment methods including BSC BHRT delivery!
  let seq = 1;
  for (const m of methods) {
    const id = seq++;
    await check(`full lifecycle [${m.network}:${m.asset}] quote -> submit -> verify -> approve -> BSC BHRT deliver`, async () => {
      const orderRes = psqlJson(`
        SELECT public.create_bhrt_multichain_order_checkout(
          '${bhrtDest}', '${m.sender}', ${m.qty}, '${m.network}', '${m.asset}',
          ${m.rate}, now(), 'staging-provider'
        );
      `, { role: "service_role" });
      assert.equal(Number(orderRes.quote.bonus_percent), m.expectedBonusPct);
      assert.equal(orderRes.quote.decimals, m.decimals);
      assert.equal(orderRes.quote.asset_to_usdt_rate.replace(/\.?0+$/, ""), m.rate.replace(/\.?0+$/, ""));
      const orderId = orderRes.order_id;
      const expectedRaw = orderRes.quote.expected_payment_amount_raw;
      const txHash = m.tx(id);

      const sub = psqlJson(`
        SELECT public.submit_bhrt_multichain_payment(
          '${orderId}', '${m.network}', '${m.asset}', '${m.sender}', '${txHash}'
        );
      `, { role: "service_role" });
      assert.equal(sub.status, "pending_verification");
      const paymentId = sub.payment_id;

      // Record pending confirmation attempt
      const attempt = psqlJson(`
        SELECT public.record_bhrt_payment_verification_attempt('${paymentId}', 1, 'Pending 1/${m.minConf}');
      `, { role: "service_role" });
      assert.equal(attempt.updated, true);

      // Replay of same txHash on same network must fail
      const replayErr = psql(`
        SELECT public.submit_bhrt_multichain_payment(
          '${orderId}', '${m.network}', '${m.asset}', '${m.sender}', '${txHash}'
        );
      `, { role: "service_role", expectFail: true });
      assert.match(replayErr, /Order is not awaiting payment/);

      // Insufficient confirmations must fail attestation finalization
      const attLow = {
        key_id: HMAC_KEY_ID, attestation_id: crypto.randomUUID(), payment_id: paymentId,
        tx_hash: txHash, chain_id: m.chainId, token_contract: m.contract,
        sender: m.sender, recipient: m.recipient, amount_raw: expectedRaw,
        transfer_index: 2, receipt_status: 1, result_code: "EXACT",
        confirmations: Math.max(1, m.minConf - 1), block_hash: m.block(id),
        issued_at: nowSec, expires_at: nowSec + 120,
      };
      const sigLow = await signPaymentAttestation(attLow, HMAC_KEY_HEX);
      const lowErr = psql(`
        SELECT public.finalize_bhrt_multichain_payment_attestation(
          '${attLow.key_id}', '${attLow.attestation_id}', '${attLow.payment_id}', '${attLow.tx_hash}',
          ${attLow.chain_id}, '${attLow.token_contract}', '${attLow.sender}', '${attLow.recipient}',
          '${attLow.amount_raw}', ${attLow.transfer_index}, ${attLow.receipt_status}, '${attLow.result_code}',
          ${attLow.confirmations}, '${attLow.block_hash}', ${attLow.issued_at}, ${attLow.expires_at}, '${sigLow}'
        );
      `, { role: "service_role", expectFail: true });
      assert.match(lowErr, /confirmation evidence/);

      // Valid signed exact payment attestation
      const att = { ...attLow, attestation_id: crypto.randomUUID(), confirmations: m.minConf };
      const sig = await signPaymentAttestation(att, HMAC_KEY_HEX);
      const fin = psqlJson(`
        SELECT public.finalize_bhrt_multichain_payment_attestation(
          '${att.key_id}', '${att.attestation_id}', '${att.payment_id}', '${att.tx_hash}',
          ${att.chain_id}, '${att.token_contract}', '${att.sender}', '${att.recipient}',
          '${att.amount_raw}', ${att.transfer_index}, ${att.receipt_status}, '${att.result_code}',
          ${att.confirmations}, '${att.block_hash}', ${att.issued_at}, ${att.expires_at}, '${sig}'
        );
      `, { role: "service_role" });
      assert.equal(fin.status, "verified");

      // Idempotent context read must succeed after finalization
      const ctx = psqlJson(`
        SELECT public.get_bhrt_multichain_payment_verification_context('${paymentId}');
      `, { role: "service_role" });
      assert.equal(ctx.payment.status, "verified");

      // Non-admin cannot approve
      const nonAdminErr = psql(`
        SELECT public.admin_review_bhrt_multichain_payment('${paymentId}', 'approved', 'nope');
      `, { role: "authenticated", uid: "00000000-0000-4000-8000-000000000001", expectFail: true });
      assert.match(nonAdminErr, /Admin access denied/);

      // Admin approves -> queues BSC delivery
      const approved = psqlJson(`
        SELECT public.admin_review_bhrt_multichain_payment('${paymentId}', 'approved', 'ok');
      `, { role: "authenticated", uid: ADMIN_UID });
      assert.equal(approved.decision, "approved");

      const statusPre = psqlJson(`
        SELECT public.get_bhrt_order_status('${orderId}', '${bhrtDest}');
      `, { role: "service_role" });
      assert.equal(statusPre.deliveries.length, 1);
      assert.equal(statusPre.deliveries[0].network, "BSC");
      assert.equal(statusPre.deliveries[0].destination_wallet, bhrtDest);
      const deliveryId = statusPre.deliveries[0].delivery_id;
      const deliveryTx = `0x${(id + 5000).toString(16).padStart(64, "0")}`;

      // Record delivery TX & confirm via signed delivery attestation
      psqlJson(`
        SELECT public.admin_record_bhrt_delivery('${deliveryId}', '${deliveryTx}');
      `, { role: "authenticated", uid: ADMIN_UID });

      // admin_get_bhrt_delivery_context MUST return bhrt_amount_raw as an exact JSON string (>53-bit integer)
      const delCtx = psqlJson(`
        SELECT public.admin_get_bhrt_delivery_context('${deliveryId}');
      `, { role: "authenticated", uid: ADMIN_UID });
      assert.equal(typeof delCtx.allocation.bhrt_amount_raw, "string");
      assert.match(delCtx.allocation.bhrt_amount_raw, /^[0-9]+$/);
      const bhrtRaw = delCtx.allocation.bhrt_amount_raw;
      const delAtt = {
        key_id: HMAC_KEY_ID, attestation_id: crypto.randomUUID(), outcome: "confirmed",
        delivery_id: deliveryId, tx_hash: deliveryTx, chain_id: 56, contract: bhrtContract,
        treasury: treasuryEvm, destination: bhrtDest, amount_raw: bhrtRaw,
        receipt_status: 1, result_code: "SUCCESS", confirmations: 15,
        block_hash: `0x${(id + 8000).toString(16).padStart(64, "0")}`,
        issued_at: nowSec, expires_at: nowSec + 120,
      };
      const delSig = await signDeliveryAttestation(delAtt, HMAC_KEY_HEX);
      const delRes = psqlJson(`
        SELECT public.finalize_bhrt_delivery_attestation(
          '${delAtt.key_id}', '${delAtt.attestation_id}', '${delAtt.outcome}', '${delAtt.delivery_id}',
          '${delAtt.tx_hash}', ${delAtt.chain_id}, '${delAtt.contract}', '${delAtt.treasury}',
          '${delAtt.destination}', '${delAtt.amount_raw}', ${delAtt.receipt_status}, '${delAtt.result_code}',
          ${delAtt.confirmations}, '${delAtt.block_hash}', ${delAtt.issued_at}, ${delAtt.expires_at}, '${delSig}'
        );
      `, { role: "service_role" });
      assert.equal(delRes.status, "delivered");

      const statusFinal = psqlJson(`
        SELECT public.get_bhrt_order_status('${orderId}', '${bhrtDest}');
      `, { role: "service_role" });
      assert.equal(statusFinal.order.status, "delivered");
      assert.equal(statusFinal.deliveries[0].status, "confirmed");
    });
  }

  // 5. Exception scenarios: underpaid, overpaid, signed rejection, replay across orders, cap, stale rate, Base58 case.
  await check("underpaid, overpaid, signed rejection, replay across orders, stale rate and Base58 case checks", async () => {
    const createOrder = (qty = "1000", network = "BSC", asset = "USDT", sender = "0x2222222222222222222222222222222222222222", rate = "1") =>
      psqlJson(`SELECT public.create_bhrt_multichain_order_checkout('${bhrtDest}', '${sender}', ${qty}, '${network}', '${asset}', ${rate}, now(), 'test');`, { role: "service_role" });

    // Underpaid cannot be approved
    const oU = createOrder();
    const txU = `0x${"a1".padStart(64, "0")}`;
    const pU = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oU.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txU}');`, { role: "service_role" }).payment_id;
    const attU = {
      key_id: HMAC_KEY_ID, attestation_id: crypto.randomUUID(), payment_id: pU,
      tx_hash: txU, chain_id: 56, token_contract: "0x55d398326f99059fF775485246999027B3197955",
      sender: "0x2222222222222222222222222222222222222222", recipient: treasuryEvm,
      amount_raw: (BigInt(oU.quote.expected_payment_amount_raw) - 1n).toString(),
      transfer_index: 0, receipt_status: 1, result_code: "UNDERPAID",
      confirmations: 15, block_hash: `0x${"b1".padStart(64, "0")}`, issued_at: nowSec, expires_at: nowSec + 120,
    };
    const sigU = await signPaymentAttestation(attU, HMAC_KEY_HEX);
    assert.equal(psqlJson(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attU.key_id}','${attU.attestation_id}','${attU.payment_id}','${attU.tx_hash}',${attU.chain_id},'${attU.token_contract}','${attU.sender}','${attU.recipient}','${attU.amount_raw}',${attU.transfer_index},${attU.receipt_status},'${attU.result_code}',${attU.confirmations},'${attU.block_hash}',${attU.issued_at},${attU.expires_at},'${sigU}');`, { role: "service_role" }).status, "underpaid");
    assert.match(psql(`SELECT public.admin_review_bhrt_multichain_payment('${pU}', 'approved', 'try');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /exact independently verified/);
    assert.equal(psqlJson(`SELECT public.admin_review_bhrt_multichain_payment('${pU}', 'rejected', 'underpaid by 1 wei');`, { role: "authenticated", uid: ADMIN_UID }).decision, "rejected");

    // Replay of txU on a brand-new order must fail unique constraint
    const oR = createOrder();
    const replayErr = psql(`SELECT public.submit_bhrt_multichain_payment('${oR.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txU.toUpperCase()}');`, { role: "service_role", expectFail: true });
    assert.match(replayErr, /duplicate key/);

    // Overpaid cannot be approved
    const txO = `0x${"a2".padStart(64, "0")}`;
    const pO = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oR.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txO}');`, { role: "service_role" }).payment_id;
    const attO = { ...attU, attestation_id: crypto.randomUUID(), payment_id: pO, tx_hash: txO, amount_raw: (BigInt(oR.quote.expected_payment_amount_raw) + 1n).toString(), result_code: "OVERPAID" };
    const sigO = await signPaymentAttestation(attO, HMAC_KEY_HEX);
    assert.equal(psqlJson(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attO.key_id}','${attO.attestation_id}','${attO.payment_id}','${attO.tx_hash}',${attO.chain_id},'${attO.token_contract}','${attO.sender}','${attO.recipient}','${attO.amount_raw}',${attO.transfer_index},${attO.receipt_status},'${attO.result_code}',${attO.confirmations},'${attO.block_hash}',${attO.issued_at},${attO.expires_at},'${sigO}');`, { role: "service_role" }).status, "overpaid");
    assert.match(psql(`SELECT public.admin_review_bhrt_multichain_payment('${pO}', 'approved', 'try');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /exact independently verified/);

    // Signed on-chain rejection & validation checks
    const oJ = createOrder();
    const txJ = `0x${"a3".padStart(64, "0")}`;
    const pJ = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oJ.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txJ}');`, { role: "service_role" }).payment_id;
    const rej = {
      key_id: HMAC_KEY_ID, attestation_id: crypto.randomUUID(), payment_id: pJ,
      tx_hash: txJ, chain_id: 56, token_contract: "0x55d398326f99059fF775485246999027B3197955",
      sender: "0x2222222222222222222222222222222222222222", recipient: treasuryEvm,
      receipt_status: 0, reason_code: "transaction_failed", confirmations: 15,
      block_hash: `0x${"b3".padStart(64, "0")}`, issued_at: nowSec, expires_at: nowSec + 120,
    };
    const rejSig = await signPaymentRejectionAttestation(rej, HMAC_KEY_HEX);
    // Mismatched reason_code vs receipt_status rejected
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rej.key_id}','${rej.attestation_id}','${rej.payment_id}','${rej.tx_hash}',${rej.chain_id},'${rej.token_contract}','${rej.sender}','${rej.recipient}',${rej.receipt_status},'wrong_sender',${rej.confirmations},'${rej.block_hash}',${rej.issued_at},${rej.expires_at},'${rejSig}');`, { role: "service_role", expectFail: true }), /does not match receipt status/);
    // Insufficient confirmations (< min_confirmations) rejected
    const rejLow = { ...rej, attestation_id: crypto.randomUUID(), confirmations: 1 };
    const rejLowSig = await signPaymentRejectionAttestation(rejLow, HMAC_KEY_HEX);
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rejLow.key_id}','${rejLow.attestation_id}','${rejLow.payment_id}','${rejLow.tx_hash}',${rejLow.chain_id},'${rejLow.token_contract}','${rejLow.sender}','${rejLow.recipient}',${rejLow.receipt_status},'${rejLow.reason_code}',${rejLow.confirmations},'${rejLow.block_hash}',${rejLow.issued_at},${rejLow.expires_at},'${rejLowSig}');`, { role: "service_role", expectFail: true }), /finality requirement/);
    // Non-EVM reason on BSC rejected
    const rejBadReason = { ...rej, attestation_id: crypto.randomUUID(), receipt_status: 1, reason_code: "ambiguous_matching_outputs" };
    const rejBadReasonSig = await signPaymentRejectionAttestation(rejBadReason, HMAC_KEY_HEX);
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rejBadReason.key_id}','${rejBadReason.attestation_id}','${rejBadReason.payment_id}','${rejBadReason.tx_hash}',${rejBadReason.chain_id},'${rejBadReason.token_contract}','${rejBadReason.sender}','${rejBadReason.recipient}',${rejBadReason.receipt_status},'${rejBadReason.reason_code}',${rejBadReason.confirmations},'${rejBadReason.block_hash}',${rejBadReason.issued_at},${rejBadReason.expires_at},'${rejBadReasonSig}');`, { role: "service_role", expectFail: true }), /not valid for this payment method/);
    // EVM block_hash missing 0x prefix rejected
    const rejNoPrefix = { ...rej, attestation_id: crypto.randomUUID(), block_hash: "b3".padStart(64, "0") };
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rejNoPrefix.key_id}','${rejNoPrefix.attestation_id}','${rejNoPrefix.payment_id}','${rejNoPrefix.tx_hash}',${rejNoPrefix.chain_id},'${rejNoPrefix.token_contract}','${rejNoPrefix.sender}','${rejNoPrefix.recipient}',${rejNoPrefix.receipt_status},'${rejNoPrefix.reason_code}',${rejNoPrefix.confirmations},'${rejNoPrefix.block_hash}',${rejNoPrefix.issued_at},${rejNoPrefix.expires_at},'${rejSig}');`, { role: "service_role", expectFail: true }), /Invalid EVM rejection evidence/);
    // Tampered confirmations with matching signature rejected by MAC check
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rej.key_id}','${rej.attestation_id}','${rej.payment_id}','${rej.tx_hash}',${rej.chain_id},'${rej.token_contract}','${rej.sender}','${rej.recipient}',${rej.receipt_status},'${rej.reason_code}',${rej.confirmations + 1},'${rej.block_hash}',${rej.issued_at},${rej.expires_at},'${rejSig}');`, { role: "service_role", expectFail: true }), /Invalid payment rejection attestation/);
    assert.equal(psqlJson(`SELECT public.reject_bhrt_multichain_payment_attestation('${rej.key_id}','${rej.attestation_id}','${rej.payment_id}','${rej.tx_hash}',${rej.chain_id},'${rej.token_contract}','${rej.sender}','${rej.recipient}',${rej.receipt_status},'${rej.reason_code}',${rej.confirmations},'${rej.block_hash}',${rej.issued_at},${rej.expires_at},'${rejSig}');`, { role: "service_role" }).status, "rejected");

    // Stale rate & cap exceeded
    assert.match(psql(`SELECT public.create_bhrt_multichain_order_checkout('${bhrtDest}', '0x2222222222222222222222222222222222222222', 1000, 'BSC', 'BNB', 450, now() - interval '125 seconds', 'stale');`, { role: "service_role", expectFail: true }), /stale/);
    assert.match(psql(`SELECT public.create_bhrt_multichain_order_checkout('${bhrtDest}', '0x2222222222222222222222222222222222222222', 400000000, 'BSC', 'USDT', 1, now(), 'cap');`, { role: "service_role", expectFail: true }), /exceeds presale cap/);

    // Future-dated rate must be rejected
    assert.match(psql(`SELECT public.create_bhrt_multichain_order_checkout('${bhrtDest}', '0x2222222222222222222222222222222222222222', 1000, 'BSC', 'BNB', 450, now() + interval '60 seconds', 'future');`, { role: "service_role", expectFail: true }), /future/);

    // Base58 TRON sender mismatch (case-sensitive) must be rejected
    const oTron = createOrder("1000", "TRON", "TRX", "TMj5h6C9pD47SjN8WxvB7sKpMWRrBgC2VW", "0.284");
    assert.match(psql(`SELECT public.submit_bhrt_multichain_payment('${oTron.order_id}', 'TRON', 'TRX', 'tmj5h6c9pd47sjn8wxvb7skpmwrrbgc2vw', '${"f1".padStart(64, "0")}');`, { role: "service_role", expectFail: true }), /Invalid TRON sender/);

    // Attestation ID replay rejection (already used attestation_id rej.attestation_id)
    const oRep = createOrder();
    const txRep = `0x${"a4".padStart(64, "0")}`;
    const pRep = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oRep.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txRep}');`, { role: "service_role" }).payment_id;
    const rejDup = { ...rej, payment_id: pRep, tx_hash: txRep };
    const rejDupSig = await signPaymentRejectionAttestation(rejDup, HMAC_KEY_HEX);
    assert.match(psql(`SELECT public.reject_bhrt_multichain_payment_attestation('${rejDup.key_id}','${rejDup.attestation_id}','${rejDup.payment_id}','${rejDup.tx_hash}',${rejDup.chain_id},'${rejDup.token_contract}','${rejDup.sender}','${rejDup.recipient}',${rejDup.receipt_status},'${rejDup.reason_code}',${rejDup.confirmations},'${rejDup.block_hash}',${rejDup.issued_at},${rejDup.expires_at},'${rejDupSig}');`, { role: "service_role", expectFail: true }), /duplicate key/);

    // Strict bonus thresholds in SQL: <= 50 USDT => 0%, > 50 and <= 100 => 5%, > 100 => 10%
    const b1 = createOrder("179998.56001151");
    assert.equal(Number(b1.quote.bonus_percent), 0);
    const b2 = createOrder("179998.56001152");
    assert.equal(Number(b2.quote.bonus_percent), 5);
    const b2Max = createOrder("359997.12002303");
    assert.equal(Number(b2Max.quote.bonus_percent), 5);
    const b3 = createOrder("359997.12002304");
    assert.equal(Number(b3.quote.bonus_percent), 10);

    // Failed delivery attestation marks delivery 'failed' so admin can record a retry TX
    const txF = `0x${"a5".padStart(64, "0")}`;
    const pF = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${b2.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txF}');`, { role: "service_role" }).payment_id;
    const attF = { ...attU, attestation_id: crypto.randomUUID(), payment_id: pF, tx_hash: txF, amount_raw: b2.quote.expected_payment_amount_raw, result_code: "EXACT" };
    const sigF = await signPaymentAttestation(attF, HMAC_KEY_HEX);
    psqlJson(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attF.key_id}','${attF.attestation_id}','${attF.payment_id}','${attF.tx_hash}',${attF.chain_id},'${attF.token_contract}','${attF.sender}','${attF.recipient}','${attF.amount_raw}',${attF.transfer_index},${attF.receipt_status},'${attF.result_code}',${attF.confirmations},'${attF.block_hash}',${attF.issued_at},${attF.expires_at},'${sigF}');`, { role: "service_role" });
    const appF = psqlJson(`SELECT public.admin_review_bhrt_multichain_payment('${pF}', 'approved', 'ok');`, { role: "authenticated", uid: ADMIN_UID });
    const delId = psqlJson(`SELECT public.get_bhrt_order_status('${b2.order_id}', '${bhrtDest}');`, { role: "service_role" }).deliveries[0].delivery_id;
    const delTxFail = `0x${"d1".padStart(64, "0")}`;
    psqlJson(`SELECT public.admin_record_bhrt_delivery('${delId}', '${delTxFail}');`, { role: "authenticated", uid: ADMIN_UID });
    const rawB2 = psql(`SELECT bhrt_amount_raw::text FROM public.bhrt_allocations WHERE id = '${appF.allocation_id}';`);
    const failDel = {
      key_id: HMAC_KEY_ID, attestation_id: crypto.randomUUID(), outcome: "failed",
      delivery_id: delId, tx_hash: delTxFail, chain_id: 56, contract: bhrtContract,
      treasury: treasuryEvm, destination: bhrtDest, amount_raw: rawB2,
      receipt_status: 0, result_code: "REVERTED", confirmations: 15,
      block_hash: `0x${"d2".padStart(64, "0")}`, issued_at: nowSec, expires_at: nowSec + 120,
    };
    const failDelSig = await signDeliveryAttestation(failDel, HMAC_KEY_HEX);
    assert.equal(psqlJson(`SELECT public.finalize_bhrt_delivery_attestation('${failDel.key_id}','${failDel.attestation_id}','${failDel.outcome}','${failDel.delivery_id}','${failDel.tx_hash}',${failDel.chain_id},'${failDel.contract}','${failDel.treasury}','${failDel.destination}','${failDel.amount_raw}',${failDel.receipt_status},'${failDel.result_code}',${failDel.confirmations},'${failDel.block_hash}',${failDel.issued_at},${failDel.expires_at},'${failDelSig}');`, { role: "service_role" }).status, "failed");
    // Retry TX must be allowed on failed delivery
    const delTxRetry = `0x${"d3".padStart(64, "0")}`;
    assert.equal(psqlJson(`SELECT public.admin_record_bhrt_delivery('${delId}', '${delTxRetry}');`, { role: "authenticated", uid: ADMIN_UID }).status, "submitted");

    // Admin dashboard returns all 6 payment methods
    const dash = psqlJson(`SELECT public.admin_get_presale_dashboard();`, { role: "authenticated", uid: ADMIN_UID });
    assert.equal(dash.payment_methods.length, 6);

    // Non-admin authenticated user cannot read admin dashboard or delivery context
    assert.match(psql(`SELECT public.admin_get_presale_dashboard();`, { role: "authenticated", uid: "00000000-0000-4000-8000-000000000001", expectFail: true }), /Admin access denied/);
    assert.match(psql(`SELECT public.admin_get_bhrt_delivery_context('${delId}');`, { role: "authenticated", uid: "00000000-0000-4000-8000-000000000001", expectFail: true }), /Admin access denied/);
    assert.equal(psqlJson(`SELECT public.admin_get_bhrt_delivery_context('${delId}');`, { role: "authenticated", uid: ADMIN_UID }).delivery.id, delId);

    // Tampered delivery HMAC signature must be rejected
    const badDelSig = "00".repeat(32);
    const delTampered = { ...failDel, attestation_id: crypto.randomUUID(), tx_hash: delTxRetry, outcome: "confirmed", receipt_status: 1, result_code: "SUCCESS" };
    assert.match(psql(`SELECT public.finalize_bhrt_delivery_attestation('${delTampered.key_id}','${delTampered.attestation_id}','${delTampered.outcome}','${delTampered.delivery_id}','${delTampered.tx_hash}',${delTampered.chain_id},'${delTampered.contract}','${delTampered.treasury}','${delTampered.destination}','${delTampered.amount_raw}',${delTampered.receipt_status},'${delTampered.result_code}',${delTampered.confirmations},'${delTampered.block_hash}',${delTampered.issued_at},${delTampered.expires_at},'${badDelSig}');`, { role: "service_role", expectFail: true }), /Invalid delivery attestation/);

    // Expired order cannot accept payment submission
    const oExp = createOrder("1000", "BSC", "USDT");
    psql(`UPDATE public.purchase_orders SET quote_expires_at = now() - interval '1 minute' WHERE id = '${oExp.order_id}';`);
    assert.match(psql(`SELECT public.submit_bhrt_multichain_payment('${oExp.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '0x${"e9".padStart(64, "0")}');`, { role: "service_role", expectFail: true }), /Order has expired/);

    // Wrong chain ID or wrong token contract rejected during payment attestation
    const oWrong = createOrder("1000", "BSC", "USDT");
    const txW = `0x${"a8".padStart(64, "0")}`;
    const pW = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oWrong.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txW}');`, { role: "service_role" }).payment_id;
    const attWrongChain = { ...attU, attestation_id: crypto.randomUUID(), payment_id: pW, tx_hash: txW, chain_id: 1, amount_raw: oWrong.quote.expected_payment_amount_raw, result_code: "EXACT" };
    const sigWrongChain = await signPaymentAttestation(attWrongChain, HMAC_KEY_HEX);
    assert.match(psql(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attWrongChain.key_id}','${attWrongChain.attestation_id}','${attWrongChain.payment_id}','${attWrongChain.tx_hash}',${attWrongChain.chain_id},'${attWrongChain.token_contract}','${attWrongChain.sender}','${attWrongChain.recipient}','${attWrongChain.amount_raw}',${attWrongChain.transfer_index},${attWrongChain.receipt_status},'${attWrongChain.result_code}',${attWrongChain.confirmations},'${attWrongChain.block_hash}',${attWrongChain.issued_at},${attWrongChain.expires_at},'${sigWrongChain}');`, { role: "service_role", expectFail: true }), /does not match configuration/);
    const attWrongTok = { ...attWrongChain, attestation_id: crypto.randomUUID(), chain_id: 56, token_contract: "0x4444444444444444444444444444444444444444" };
    const sigWrongTok = await signPaymentAttestation(attWrongTok, HMAC_KEY_HEX);
    assert.match(psql(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attWrongTok.key_id}','${attWrongTok.attestation_id}','${attWrongTok.payment_id}','${attWrongTok.tx_hash}',${attWrongTok.chain_id},'${attWrongTok.token_contract}','${attWrongTok.sender}','${attWrongTok.recipient}','${attWrongTok.amount_raw}',${attWrongTok.transfer_index},${attWrongTok.receipt_status},'${attWrongTok.result_code}',${attWrongTok.confirmations},'${attWrongTok.block_hash}',${attWrongTok.issued_at},${attWrongTok.expires_at},'${sigWrongTok}');`, { role: "service_role", expectFail: true }), /does not match configuration/);

    // Presale allocation cap enforcement across active reservations (400M total incl. 10% bonus)
    assert.match(psql(`SELECT public.create_bhrt_multichain_order_checkout('${bhrtDest}', '0x2222222222222222222222222222222222222222', 363636363, 'BSC', 'USDT', 1, now(), 'cap-remaining');`, { role: "service_role", expectFail: true }), /Insufficient BHRT allocation remaining/);

    // admin_record_bhrt_delivery rejects NULL tx_hash and non-BSC delivery rows
    assert.match(psql(`SELECT public.admin_record_bhrt_delivery('${delId}', NULL);`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /Invalid transaction hash/);
    psql(`UPDATE public.token_deliveries SET status = 'failed', network = 'ETHEREUM' WHERE id = '${delId}';`);
    assert.match(psql(`SELECT public.admin_record_bhrt_delivery('${delId}', '0x${"d4".padStart(64, "0")}');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /not available for submission/);
    psql(`UPDATE public.token_deliveries SET network = 'BSC' WHERE id = '${delId}';`);

    // Verified payment cannot be approved while its payment method is disabled
    const oDis = createOrder("1000", "BSC", "USDT");
    const txDis = `0x${"a9".padStart(64, "0")}`;
    const pDis = psqlJson(`SELECT public.submit_bhrt_multichain_payment('${oDis.order_id}', 'BSC', 'USDT', '0x2222222222222222222222222222222222222222', '${txDis}');`, { role: "service_role" }).payment_id;
    const attDis = { ...attU, attestation_id: crypto.randomUUID(), payment_id: pDis, tx_hash: txDis, amount_raw: oDis.quote.expected_payment_amount_raw, result_code: "EXACT" };
    const sigDis = await signPaymentAttestation(attDis, HMAC_KEY_HEX);
    assert.equal(psqlJson(`SELECT public.finalize_bhrt_multichain_payment_attestation('${attDis.key_id}','${attDis.attestation_id}','${attDis.payment_id}','${attDis.tx_hash}',${attDis.chain_id},'${attDis.token_contract}','${attDis.sender}','${attDis.recipient}','${attDis.amount_raw}',${attDis.transfer_index},${attDis.receipt_status},'${attDis.result_code}',${attDis.confirmations},'${attDis.block_hash}',${attDis.issued_at},${attDis.expires_at},'${sigDis}');`, { role: "service_role" }).status, "verified");
    // Mismatched receiving address snapshot must block approval
    psql(`UPDATE public.purchase_orders SET receiving_address_snapshot = '0x9999999999999999999999999999999999999999' WHERE id = '${oDis.order_id}';`);
    assert.match(psql(`SELECT public.admin_review_bhrt_multichain_payment('${pDis}', 'approved', 'bad addr');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /addresses do not match/);
    psql(`UPDATE public.purchase_orders SET receiving_address_snapshot = '${treasuryEvm}' WHERE id = '${oDis.order_id}';`);
    // Mismatched payment/order asset must block approval
    psql(`UPDATE public.purchase_orders SET payment_asset = 'BNB' WHERE id = '${oDis.order_id}';`);
    assert.match(psql(`SELECT public.admin_review_bhrt_multichain_payment('${pDis}', 'approved', 'bad asset');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /method does not match order/);
    psql(`UPDATE public.purchase_orders SET payment_asset = 'USDT' WHERE id = '${oDis.order_id}';`);
    // Disabled payment method must block approval, while rejection remains allowed
    psql(`UPDATE public.payment_network_config SET enabled = false WHERE network = 'BSC' AND asset = 'USDT';`);
    assert.match(psql(`SELECT public.admin_review_bhrt_multichain_payment('${pDis}', 'approved', 'try disabled');`, { role: "authenticated", uid: ADMIN_UID, expectFail: true }), /disabled or unavailable/);
    assert.equal(psqlJson(`SELECT public.admin_review_bhrt_multichain_payment('${pDis}', 'rejected', 'method paused');`, { role: "authenticated", uid: ADMIN_UID }).decision, "rejected");
    psql(`UPDATE public.payment_network_config SET enabled = true WHERE network = 'BSC' AND asset = 'USDT';`);
  });

  console.log(`\nALL ${passed} POSTGRESQL STAGING INTEGRATION CHECKS PASSED.`);
} finally {
  try { pgExec("pg_ctl", ["-D", dataDir, "-m", "immediate", "stop"]); } catch {}
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(sockDir, { recursive: true, force: true });
}
