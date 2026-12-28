BEGIN;

-- 1. Preserve full 18-decimal precision for server-quoted crypto-to-USDT rates
--    and record quote rate provenance without altering existing treasury rows.
ALTER TABLE public.purchase_orders
  ALTER COLUMN asset_to_usdt_rate TYPE numeric(36,18);

ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS exchange_rate_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS exchange_rate_provider text;

-- Helpful lookup indexes for cap checks, status polling, and duplicate audits.
CREATE INDEX IF NOT EXISTS purchase_orders_status_expiry_idx
  ON public.purchase_orders (status, quote_expires_at);
CREATE INDEX IF NOT EXISTS crypto_payments_order_id_idx
  ON public.crypto_payments (order_id);
CREATE INDEX IF NOT EXISTS admin_reviews_payment_id_idx
  ON public.admin_reviews (payment_id);

-- Enforce valid method/asset pairs on configuration without enabling any row.
DO $config_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'payment_network_config_method_check'
      AND conrelid = 'public.payment_network_config'::regclass
  ) THEN
    ALTER TABLE public.payment_network_config
      ADD CONSTRAINT payment_network_config_method_check CHECK (
        (network = 'BSC' AND asset = 'USDT' AND decimals = 18 AND token_contract IS NOT NULL)
        OR (network = 'BSC' AND asset = 'BNB' AND decimals = 18 AND token_contract IS NULL)
        OR (network = 'TRON' AND asset = 'USDT' AND decimals = 6 AND token_contract IS NOT NULL)
        OR (network = 'TRON' AND asset = 'TRX' AND decimals = 6 AND token_contract IS NULL)
        OR (network = 'ETHEREUM' AND asset = 'ETH' AND decimals = 18 AND token_contract IS NULL)
        OR (network = 'BITCOIN' AND asset = 'BTC' AND decimals = 8 AND token_contract IS NULL)
      );
  END IF;
END;
$config_check$;

-- Helper: address equality is case-sensitive for TRON and legacy Base58 Bitcoin,
-- and case-insensitive for EVM hex and Bitcoin bech32 (bc1...).
CREATE OR REPLACE FUNCTION bhrt_private.addresses_match(
  p_network text,
  p_left text,
  p_right text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_left IS NULL OR p_right IS NULL THEN false
    WHEN p_network IN ('BSC', 'ETHEREUM') THEN pg_catalog.lower(p_left) = pg_catalog.lower(p_right)
    WHEN p_network = 'BITCOIN'
         AND pg_catalog.lower(p_left) LIKE 'bc1%'
         AND pg_catalog.lower(p_right) LIKE 'bc1%'
      THEN pg_catalog.lower(p_left) = pg_catalog.lower(p_right)
    ELSE p_left = p_right
  END;
$function$;
ALTER FUNCTION bhrt_private.addresses_match(text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION bhrt_private.addresses_match(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- 1b. CRITICAL FIX: Both MAC verifiers previously called extensions.decode(),
--     which does not exist (decode() lives in pg_catalog) and was silently
--     caught by EXCEPTION WHEN OTHERS, causing every attestation to fail.
CREATE OR REPLACE FUNCTION bhrt_private.verify_payment_attestation_mac(
  p_key_id text, p_message text, p_signature text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_key bytea;
  v_expected bytea;
  v_supplied bytea;
  v_diff integer := 0;
  v_i integer;
BEGIN
  IF p_key_id IS NULL OR p_message IS NULL OR p_signature IS NULL
     OR p_key_id !~ '^[A-Za-z0-9_-]{1,32}$'
     OR p_signature !~* '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  SELECT k.key_material INTO v_key
  FROM bhrt_private.delivery_attestation_keys AS k
  WHERE k.key_id = p_key_id AND k.active = true
    AND k.valid_from <= pg_catalog.clock_timestamp()
    AND (k.accept_until IS NULL OR k.accept_until > pg_catalog.clock_timestamp());
  IF NOT FOUND OR pg_catalog.octet_length(v_key) <> 32 THEN RETURN false; END IF;
  v_expected := extensions.hmac(pg_catalog.convert_to(p_message, 'UTF8'), v_key, 'sha256');
  v_supplied := pg_catalog.decode(pg_catalog.lower(p_signature), 'hex');
  IF pg_catalog.octet_length(v_expected) <> 32 OR pg_catalog.octet_length(v_supplied) <> 32 THEN RETURN false; END IF;
  FOR v_i IN 0..31 LOOP
    v_diff := v_diff | (pg_catalog.get_byte(v_expected, v_i) # pg_catalog.get_byte(v_supplied, v_i));
  END LOOP;
  RETURN v_diff = 0;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$function$;
ALTER FUNCTION bhrt_private.verify_payment_attestation_mac(text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION bhrt_private.verify_payment_attestation_mac(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION bhrt_private.verify_delivery_attestation_mac(
  p_key_id text, p_attestation_id uuid, p_outcome text, p_delivery_id uuid,
  p_tx_hash text, p_chain_id bigint, p_contract text, p_treasury text,
  p_destination text, p_amount_raw text, p_receipt_status integer,
  p_result_code text, p_confirmations integer, p_block_hash text,
  p_issued_at bigint, p_expires_at bigint, p_signature text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_key bytea;
  v_expected bytea;
  v_supplied bytea;
  v_message text;
  v_diff integer := 0;
  v_i integer;
BEGIN
  IF p_key_id IS NULL OR p_attestation_id IS NULL OR p_outcome IS NULL
     OR p_delivery_id IS NULL OR p_tx_hash IS NULL OR p_chain_id IS NULL
     OR p_contract IS NULL OR p_treasury IS NULL OR p_destination IS NULL
     OR p_amount_raw IS NULL OR p_receipt_status IS NULL OR p_result_code IS NULL
     OR p_confirmations IS NULL OR p_block_hash IS NULL OR p_issued_at IS NULL
     OR p_expires_at IS NULL OR p_signature IS NULL
     OR p_key_id !~ '^[A-Za-z0-9_-]{1,32}$'
     OR p_outcome NOT IN ('confirmed', 'failed')
     OR p_tx_hash !~* '^0x[0-9a-f]{64}$'
     OR p_contract !~* '^0x[0-9a-f]{40}$'
     OR p_treasury !~* '^0x[0-9a-f]{40}$'
     OR p_destination !~* '^0x[0-9a-f]{40}$'
     OR p_amount_raw !~ '^[0-9]+$'
     OR p_block_hash !~* '^0x[0-9a-f]{64}$'
     OR p_signature !~* '^[0-9a-f]{64}$'
     OR p_receipt_status NOT IN (0, 1)
     OR p_result_code NOT IN ('SUCCESS', 'REVERTED', 'INVALID_TRANSFER')
     OR p_confirmations < 1 THEN
    RETURN false;
  END IF;

  SELECT k.key_material INTO v_key
  FROM bhrt_private.delivery_attestation_keys AS k
  WHERE k.key_id = p_key_id AND k.active = true
    AND k.valid_from <= pg_catalog.clock_timestamp()
    AND (k.accept_until IS NULL OR k.accept_until > pg_catalog.clock_timestamp());
  IF NOT FOUND OR pg_catalog.octet_length(v_key) <> 32 THEN RETURN false; END IF;

  v_message := pg_catalog.concat_ws('|',
    'bhrt-delivery-attestation-v1', p_key_id, p_attestation_id::text,
    p_outcome, p_delivery_id::text, pg_catalog.lower(p_tx_hash),
    p_chain_id::text, pg_catalog.lower(p_contract), pg_catalog.lower(p_treasury),
    pg_catalog.lower(p_destination), p_amount_raw, p_receipt_status::text,
    p_result_code, p_confirmations::text, pg_catalog.lower(p_block_hash),
    p_issued_at::text, p_expires_at::text
  );
  v_expected := extensions.hmac(pg_catalog.convert_to(v_message, 'UTF8'), v_key, 'sha256');
  v_supplied := pg_catalog.decode(pg_catalog.lower(p_signature), 'hex');
  IF pg_catalog.octet_length(v_expected) <> 32 OR pg_catalog.octet_length(v_supplied) <> 32 THEN
    RETURN false;
  END IF;
  FOR v_i IN 0..31 LOOP
    v_diff := v_diff | (pg_catalog.get_byte(v_expected, v_i) # pg_catalog.get_byte(v_supplied, v_i));
  END LOOP;
  RETURN v_diff = 0;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$function$;
ALTER FUNCTION bhrt_private.verify_delivery_attestation_mac(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION bhrt_private.verify_delivery_attestation_mac(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated, service_role;

-- 2. Replace create_bhrt_multichain_order_checkout to record rate metadata,
--    enforce per-method precision/contract checks, and guard against dust subtotals.
DROP FUNCTION IF EXISTS public.create_bhrt_multichain_order_checkout(text, text, numeric, text, text, numeric);

CREATE OR REPLACE FUNCTION public.create_bhrt_multichain_order_checkout(
  p_bhrt_receiving_wallet text,
  p_payment_sender_wallet text,
  p_bhrt_quantity numeric,
  p_network text,
  p_asset text,
  p_asset_to_usdt_rate numeric,
  p_rate_updated_at timestamptz DEFAULT NULL,
  p_rate_provider text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_config record;
  v_order public.purchase_orders%ROWTYPE;
  v_subtotal numeric;
  v_bonus_percent numeric;
  v_bonus numeric;
  v_total numeric;
  v_payment_amount numeric;
  v_payment_raw numeric;
  v_reserved_bhrt numeric;
  v_order_id uuid;
  v_expected_decimals integer;
  v_is_token boolean;
  v_rate_updated_at timestamptz := COALESCE(p_rate_updated_at, now());
  v_rate_provider text := NULLIF(trim(COALESCE(p_rate_provider, '')), '');
  v_sender text := trim(COALESCE(p_payment_sender_wallet, ''));
  v_receiver text := trim(COALESCE(p_bhrt_receiving_wallet, ''));
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF v_receiver !~* '^0x[a-f0-9]{40}$' THEN
    RAISE EXCEPTION 'Invalid BHRT receiving wallet';
  END IF;

  IF length(v_sender) = 0 THEN
    RAISE EXCEPTION 'Payment sender wallet required';
  END IF;

  IF p_bhrt_quantity IS NULL
     OR p_bhrt_quantity <= 0
     OR p_bhrt_quantity > 400000000
     OR scale(p_bhrt_quantity) > 18
     OR p_bhrt_quantity <> round(p_bhrt_quantity, 18) THEN
    RAISE EXCEPTION 'Invalid BHRT quantity';
  END IF;

  IF p_asset_to_usdt_rate IS NULL OR p_asset_to_usdt_rate <= 0 OR scale(p_asset_to_usdt_rate) > 18 THEN
    RAISE EXCEPTION 'A positive server-quoted asset to USDT rate is required';
  END IF;

  IF v_rate_updated_at > now() + interval '30 seconds' THEN
    RAISE EXCEPTION 'Exchange rate timestamp is in the future';
  END IF;

  IF p_asset <> 'USDT' AND p_rate_updated_at IS NOT NULL
     AND p_rate_updated_at < now() - interval '120 seconds' THEN
    RAISE EXCEPTION 'Exchange rate is stale';
  END IF;

  IF length(COALESCE(v_rate_provider, '')) > 120 THEN
    RAISE EXCEPTION 'Exchange rate provider label is too long';
  END IF;

  IF p_network = 'BSC' AND p_asset = 'USDT' THEN
    v_expected_decimals := 18; v_is_token := true;
  ELSIF p_network = 'BSC' AND p_asset = 'BNB' THEN
    v_expected_decimals := 18; v_is_token := false;
  ELSIF p_network = 'TRON' AND p_asset = 'USDT' THEN
    v_expected_decimals := 6; v_is_token := true;
  ELSIF p_network = 'TRON' AND p_asset = 'TRX' THEN
    v_expected_decimals := 6; v_is_token := false;
  ELSIF p_network = 'ETHEREUM' AND p_asset = 'ETH' THEN
    v_expected_decimals := 18; v_is_token := false;
  ELSIF p_network = 'BITCOIN' AND p_asset = 'BTC' THEN
    v_expected_decimals := 8; v_is_token := false;
  ELSE
    RAISE EXCEPTION 'Unsupported network and asset combination';
  END IF;

  IF p_asset = 'USDT' AND p_asset_to_usdt_rate <> 1 THEN
    RAISE EXCEPTION 'USDT rate must equal 1';
  END IF;

  IF p_network IN ('BSC', 'ETHEREUM') AND v_sender !~* '^0x[a-f0-9]{40}$' THEN
    RAISE EXCEPTION 'Invalid EVM sender wallet';
  ELSIF p_network = 'TRON' AND v_sender !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
    RAISE EXCEPTION 'Invalid TRON sender wallet';
  ELSIF p_network = 'BITCOIN' AND v_sender !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
    RAISE EXCEPTION 'Invalid Bitcoin sender wallet';
  END IF;

  SELECT *
  INTO v_config
  FROM public.payment_network_config
  WHERE network = p_network
    AND asset = p_asset
    AND enabled = true
  FOR SHARE;

  IF NOT FOUND
     OR v_config.receiving_address IS NULL
     OR v_config.decimals IS DISTINCT FROM v_expected_decimals
     OR v_config.min_confirmations IS NULL
     OR v_config.min_confirmations < 1 THEN
    RAISE EXCEPTION 'Payment method unavailable';
  END IF;

  IF (v_is_token AND v_config.token_contract IS NULL)
     OR (NOT v_is_token AND v_config.token_contract IS NOT NULL) THEN
    RAISE EXCEPTION 'Payment token contract configuration mismatch';
  END IF;

  -- Preserve existing BHRT pricing (0.27778 USDT / 1,000 BHRT) and strict bonus rules.
  v_subtotal := (p_bhrt_quantity / 1000) * 0.27778;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'USDT subtotal must be positive';
  END IF;

  IF v_subtotal > 100 THEN
    v_bonus_percent := 10;
  ELSIF v_subtotal > 50 THEN
    v_bonus_percent := 5;
  ELSE
    v_bonus_percent := 0;
  END IF;

  v_total := round(
    p_bhrt_quantity + (p_bhrt_quantity * v_bonus_percent / 100),
    18
  );
  v_bonus := v_total - p_bhrt_quantity;

  IF v_total > 400000000 THEN
    RAISE EXCEPTION 'Bonus-inclusive BHRT quantity exceeds presale cap';
  END IF;

  v_payment_amount := v_subtotal / p_asset_to_usdt_rate;
  v_payment_raw := round(v_payment_amount * power(10::numeric, v_config.decimals));

  IF v_payment_raw <= 0 THEN
    RAISE EXCEPTION 'Payment amount below minimum raw unit';
  END IF;

  v_payment_amount := v_payment_raw / power(10::numeric, v_config.decimals);

  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);

  SELECT
    COALESCE((
      SELECT sum(po.total_bhrt::numeric)
      FROM public.purchase_orders po
      WHERE po.status IN (
        'payment_submitted', 'underpaid', 'overpaid',
        'verified', 'approved', 'delivery_pending', 'delivered'
      )
      OR (
        po.status = 'pending_payment'
        AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now())
      )
    ), 0)
    +
    COALESCE((
      SELECT sum(a.bhrt_amount_raw::numeric / 1000000000000000000::numeric)
      FROM public.bhrt_allocations a
      WHERE a.order_id IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM public.purchase_orders po
           WHERE po.id = a.order_id
             AND (
               po.status IN (
                 'payment_submitted', 'underpaid', 'overpaid',
                 'verified', 'approved', 'delivery_pending', 'delivered'
               )
               OR (
                 po.status = 'pending_payment'
                 AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now())
               )
             )
         )
    ), 0)
  INTO v_reserved_bhrt;

  IF v_reserved_bhrt + v_total > 400000000 THEN
    RAISE EXCEPTION 'Insufficient BHRT allocation remaining';
  END IF;

  INSERT INTO public.purchase_orders (
    buyer_wallet,
    bhrt_receiving_wallet,
    payment_sender_wallet,
    bhrt_quantity,
    base_price_usdt_per_1000,
    subtotal_usdt,
    bonus_percent,
    bonus_bhrt,
    total_bhrt,
    payment_network,
    payment_asset,
    expected_payment_amount,
    expected_payment_amount_raw,
    asset_to_usdt_rate,
    exchange_rate_updated_at,
    exchange_rate_provider,
    receiving_address_snapshot,
    quote_expires_at
  )
  VALUES (
    v_receiver,
    v_receiver,
    v_sender,
    p_bhrt_quantity,
    0.27778,
    v_subtotal,
    v_bonus_percent,
    v_bonus,
    v_total,
    p_network,
    p_asset,
    v_payment_amount,
    v_payment_raw,
    p_asset_to_usdt_rate,
    v_rate_updated_at,
    v_rate_provider,
    v_config.receiving_address,
    now() + interval '30 minutes'
  )
  RETURNING id INTO v_order_id;

  SELECT * INTO STRICT v_order
  FROM public.purchase_orders
  WHERE id = v_order_id;

  RETURN jsonb_build_object(
    'order_id', v_order.id,
    'quote', jsonb_build_object(
      'bhrt_quantity', v_order.total_bhrt::text,
      'base_bhrt_quantity', v_order.bhrt_quantity::text,
      'bonus_bhrt', v_order.bonus_bhrt::text,
      'bonus_percent', v_order.bonus_percent,
      'subtotal_usdt', v_order.subtotal_usdt::text,
      'expected_payment_amount', v_order.expected_payment_amount::text,
      'expected_payment_amount_raw', v_order.expected_payment_amount_raw::text,
      'receiving_address', v_order.receiving_address_snapshot,
      'quote_expires_at', v_order.quote_expires_at,
      'payment_network', v_order.payment_network,
      'payment_asset', v_order.payment_asset,
      'asset_to_usdt_rate', v_order.asset_to_usdt_rate::text,
      'exchange_rate_updated_at', v_order.exchange_rate_updated_at,
      'exchange_rate_provider', v_order.exchange_rate_provider,
      'decimals', v_config.decimals,
      'min_confirmations', v_config.min_confirmations,
      'token_contract', v_config.token_contract,
      'payment_sender_wallet', v_sender,
      'bhrt_receiving_wallet', v_receiver
    )
  );
END;
$function$;
ALTER FUNCTION public.create_bhrt_multichain_order_checkout(text, text, numeric, text, text, numeric, timestamptz, text) OWNER TO postgres;

-- 3. Tighten submit_bhrt_multichain_payment with case-aware Base58 address matching.
CREATE OR REPLACE FUNCTION public.submit_bhrt_multichain_payment(
  p_order_id uuid,
  p_network text,
  p_asset text,
  p_payment_sender_wallet text,
  p_tx_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_order public.purchase_orders%ROWTYPE;
  v_config public.payment_network_config%ROWTYPE;
  v_payment_id uuid;
  v_sender text := trim(COALESCE(p_payment_sender_wallet, ''));
  v_tx text := lower(trim(COALESCE(p_tx_hash, '')));
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF length(v_tx) = 0 OR length(v_sender) = 0 THEN
    RAISE EXCEPTION 'Transaction hash and sender wallet required';
  END IF;

  IF p_network IN ('BSC', 'ETHEREUM') THEN
    IF v_tx !~ '^0x[a-f0-9]{64}$' OR v_sender !~* '^0x[a-f0-9]{40}$' THEN
      RAISE EXCEPTION 'Invalid EVM transaction or sender';
    END IF;
  ELSIF p_network IN ('TRON', 'BITCOIN') THEN
    IF v_tx !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'Invalid transaction hash';
    END IF;
    IF p_network = 'TRON' AND v_sender !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'Invalid TRON sender';
    END IF;
    IF p_network = 'BITCOIN' AND v_sender !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
      RAISE EXCEPTION 'Invalid Bitcoin sender';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported network';
  END IF;

  IF NOT (
    (p_network = 'BSC' AND p_asset IN ('USDT', 'BNB'))
    OR (p_network = 'TRON' AND p_asset IN ('USDT', 'TRX'))
    OR (p_network = 'BITCOIN' AND p_asset = 'BTC')
    OR (p_network = 'ETHEREUM' AND p_asset = 'ETH')
  ) THEN
    RAISE EXCEPTION 'Unsupported payment method';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);

  SELECT * INTO v_order FROM public.purchase_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  IF v_order.status <> 'pending_payment' THEN RAISE EXCEPTION 'Order is not awaiting payment'; END IF;
  IF v_order.quote_expires_at <= now() THEN RAISE EXCEPTION 'Order has expired'; END IF;
  IF v_order.payment_network <> p_network OR v_order.payment_asset <> p_asset THEN
    RAISE EXCEPTION 'Payment method does not match order';
  END IF;
  IF NOT bhrt_private.addresses_match(p_network, v_order.payment_sender_wallet, v_sender) THEN
    RAISE EXCEPTION 'Payment sender wallet does not match order';
  END IF;

  SELECT * INTO v_config FROM public.payment_network_config
  WHERE network = p_network AND asset = p_asset AND enabled = true FOR SHARE;

  IF NOT FOUND
     OR NOT bhrt_private.addresses_match(p_network, v_config.receiving_address, v_order.receiving_address_snapshot) THEN
    RAISE EXCEPTION 'Payment method unavailable or receiving address changed';
  END IF;

  INSERT INTO public.crypto_payments (
    order_id, buyer_wallet, payment_sender_wallet, network, asset, tx_hash,
    transfer_index, received_amount_raw, expected_amount_raw,
    receiving_address, confirmations, status, verification_note
  ) VALUES (
    v_order.id,
    COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet),
    v_sender,
    p_network,
    p_asset,
    v_tx,
    0,
    0,
    v_order.expected_payment_amount_raw,
    v_order.receiving_address_snapshot,
    0,
    'pending_verification',
    'Submitted; independent network verification pending'
  ) RETURNING id INTO v_payment_id;

  UPDATE public.purchase_orders
  SET status = 'payment_submitted', updated_at = now()
  WHERE id = v_order.id;

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'order_id', v_order.id,
    'status', 'pending_verification'
  );
END;
$function$;
ALTER FUNCTION public.submit_bhrt_multichain_payment(uuid, text, text, text, text) OWNER TO postgres;

-- 4. Fix get_bhrt_multichain_payment_verification_context to allow idempotent
--    status reads on already-finalized payments without failing.
CREATE OR REPLACE FUNCTION public.get_bhrt_multichain_payment_verification_context(p_payment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_payment public.crypto_payments%ROWTYPE;
  v_order public.purchase_orders%ROWTYPE;
  v_config public.payment_network_config%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  IF v_payment.status = 'pending_verification' THEN
    IF v_order.status <> 'payment_submitted' THEN
      RAISE EXCEPTION 'Order is not pending verification';
    END IF;
    SELECT * INTO v_config FROM public.payment_network_config
    WHERE network = v_payment.network AND asset = v_payment.asset AND enabled = true;
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment method is disabled or unavailable'; END IF;
  ELSE
    SELECT * INTO v_config FROM public.payment_network_config
    WHERE network = v_payment.network AND asset = v_payment.asset;
  END IF;
  RETURN jsonb_build_object(
    'payment', jsonb_set(
      jsonb_set(to_jsonb(v_payment), '{expected_amount_raw}', COALESCE(to_jsonb(v_payment.expected_amount_raw::text), 'null'::jsonb)),
      '{received_amount_raw}', COALESCE(to_jsonb(v_payment.received_amount_raw::text), 'null'::jsonb)
    ),
    'order', jsonb_set(
      to_jsonb(v_order), '{expected_payment_amount_raw}', COALESCE(to_jsonb(v_order.expected_payment_amount_raw::text), 'null'::jsonb)
    ),
    'config', to_jsonb(v_config)
  );
END;
$function$;
ALTER FUNCTION public.get_bhrt_multichain_payment_verification_context(uuid) OWNER TO postgres;

-- 5. Persist confirmation progress & diagnostic notes while still pending verification.
CREATE OR REPLACE FUNCTION public.record_bhrt_payment_verification_attempt(
  p_payment_id uuid,
  p_confirmations integer,
  p_note text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_confirmations integer := GREATEST(COALESCE(p_confirmations, 0), 0);
  v_note text := left(NULLIF(trim(COALESCE(p_note, '')), ''), 500);
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  UPDATE public.crypto_payments
  SET confirmations = GREATEST(confirmations, v_confirmations),
      verification_note = COALESCE(v_note, verification_note),
      updated_at = pg_catalog.now()
  WHERE id = p_payment_id AND status = 'pending_verification';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('updated', false);
  END IF;
  RETURN jsonb_build_object('updated', true, 'confirmations', v_confirmations);
END;
$function$;
ALTER FUNCTION public.record_bhrt_payment_verification_attempt(uuid, integer, text) OWNER TO postgres;

-- 6. Tighten finalize_bhrt_multichain_payment_attestation with case-aware Base58
--    comparisons for TRON/legacy Bitcoin and TRON token contracts.
CREATE OR REPLACE FUNCTION public.finalize_bhrt_multichain_payment_attestation(
  p_key_id text, p_attestation_id uuid, p_payment_id uuid, p_tx_hash text,
  p_chain_id bigint, p_token_contract text, p_sender text, p_recipient text,
  p_amount_raw text, p_transfer_index integer, p_receipt_status integer,
  p_result_code text, p_confirmations integer, p_block_hash text,
  p_issued_at bigint, p_expires_at bigint, p_signature text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_payment public.crypto_payments%ROWTYPE;
  v_order public.purchase_orders%ROWTYPE;
  v_config public.payment_network_config%ROWTYPE;
  v_expected_raw numeric;
  v_received_raw numeric;
  v_now bigint := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint;
  v_order_status text;
  v_payment_status text;
  v_message text;
  v_expected_chain bigint;
  v_expected_contract text;
  v_sender text;
  v_receiving_wallet text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  IF p_key_id IS NULL OR p_attestation_id IS NULL OR p_payment_id IS NULL
     OR p_tx_hash IS NULL OR p_chain_id IS NULL OR p_token_contract IS NULL
     OR p_sender IS NULL OR p_recipient IS NULL OR p_amount_raw IS NULL
     OR p_transfer_index IS NULL OR p_receipt_status IS NULL OR p_result_code IS NULL
     OR p_confirmations IS NULL OR p_block_hash IS NULL OR p_issued_at IS NULL
     OR p_expires_at IS NULL OR p_signature IS NULL THEN
    RAISE EXCEPTION 'Payment attestation fields are required';
  END IF;
  IF p_amount_raw !~ '^[0-9]+$' OR p_amount_raw::numeric <= 0
     OR p_transfer_index < 0 OR p_receipt_status <> 1
     OR p_block_hash !~* '^(0x)?[0-9a-f]{64}$' OR p_confirmations < 1
     OR p_issued_at > v_now + 30 OR p_expires_at <= v_now
     OR p_expires_at <= p_issued_at OR p_expires_at - p_issued_at > 300 THEN
    RAISE EXCEPTION 'Payment attestation evidence is invalid or expired';
  END IF;
  IF p_result_code NOT IN ('EXACT', 'UNDERPAID', 'OVERPAID') THEN RAISE EXCEPTION 'Invalid payment result'; END IF;

  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'pending_verification'
     OR lower(v_payment.tx_hash) IS DISTINCT FROM lower(p_tx_hash) THEN
    RAISE EXCEPTION 'Payment changed before attestation finalization';
  END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status <> 'payment_submitted'
     OR v_order.payment_network <> v_payment.network OR v_order.payment_asset <> v_payment.asset THEN
    RAISE EXCEPTION 'Order changed before attestation finalization';
  END IF;
  SELECT * INTO STRICT v_config FROM public.payment_network_config
  WHERE network = v_payment.network AND asset = v_payment.asset AND enabled = true;

  v_sender := COALESCE(v_payment.payment_sender_wallet, v_payment.buyer_wallet);
  v_receiving_wallet := COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet);
  v_expected_chain := CASE v_payment.network
    WHEN 'BSC' THEN 56 WHEN 'ETHEREUM' THEN 1 WHEN 'TRON' THEN 728126428 WHEN 'BITCOIN' THEN 0 ELSE -1 END;
  v_expected_contract := COALESCE(v_config.token_contract, 'native');

  IF p_chain_id <> v_expected_chain
     OR NOT (
       (v_expected_contract = 'native' AND p_token_contract = 'native')
       OR (v_expected_contract <> 'native' AND bhrt_private.addresses_match(v_payment.network, p_token_contract, v_expected_contract))
     )
     OR NOT bhrt_private.addresses_match(v_payment.network, p_sender, v_sender)
     OR NOT bhrt_private.addresses_match(v_payment.network, p_recipient, v_payment.receiving_address)
     OR NOT bhrt_private.addresses_match(v_payment.network, v_payment.receiving_address, v_order.receiving_address_snapshot)
     OR lower(v_payment.buyer_wallet) IS DISTINCT FROM lower(v_receiving_wallet)
     OR v_config.min_confirmations IS NULL OR v_config.min_confirmations < 1
     OR p_confirmations < v_config.min_confirmations THEN
    RAISE EXCEPTION 'Payment network, address, contract or confirmation evidence does not match configuration';
  END IF;
  IF v_payment.network IN ('BSC', 'ETHEREUM') THEN
    IF p_tx_hash !~* '^0x[0-9a-f]{64}$' OR p_sender !~* '^0x[0-9a-f]{40}$' OR p_recipient !~* '^0x[0-9a-f]{40}$' THEN
      RAISE EXCEPTION 'Invalid EVM payment evidence';
    END IF;
  ELSIF v_payment.network = 'TRON' THEN
    IF p_tx_hash !~* '^[0-9a-f]{64}$' OR p_sender !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' OR p_recipient !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'Invalid TRON payment evidence';
    END IF;
  ELSIF v_payment.network = 'BITCOIN' THEN
    IF p_tx_hash !~* '^[0-9a-f]{64}$'
       OR p_sender !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$'
       OR p_recipient !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
      RAISE EXCEPTION 'Invalid Bitcoin payment evidence';
    END IF;
  END IF;

  v_message := pg_catalog.concat_ws('|',
    'bhrt-payment-attestation-v1', p_key_id, p_attestation_id::text,
    p_payment_id::text, pg_catalog.lower(p_tx_hash), p_chain_id::text,
    pg_catalog.lower(p_token_contract), pg_catalog.lower(p_sender), pg_catalog.lower(p_recipient),
    p_amount_raw, p_transfer_index::text, p_receipt_status::text, p_result_code,
    p_confirmations::text, pg_catalog.lower(p_block_hash), p_issued_at::text, p_expires_at::text
  );
  IF NOT bhrt_private.verify_payment_attestation_mac(p_key_id, v_message, p_signature) THEN
    RAISE EXCEPTION 'Invalid payment attestation';
  END IF;

  v_expected_raw := v_order.expected_payment_amount_raw::numeric;
  v_received_raw := p_amount_raw::numeric;
  IF v_expected_raw IS NULL OR v_expected_raw <= 0
     OR v_payment.expected_amount_raw::numeric IS DISTINCT FROM v_expected_raw THEN
    RAISE EXCEPTION 'Invalid or inconsistent stored payment quote';
  END IF;
  IF v_received_raw = v_expected_raw THEN v_order_status := 'verified'; v_payment_status := 'verified';
  ELSIF v_received_raw < v_expected_raw THEN v_order_status := 'underpaid'; v_payment_status := 'underpaid';
  ELSE v_order_status := 'overpaid'; v_payment_status := 'overpaid'; END IF;
  IF (v_order_status = 'verified' AND p_result_code <> 'EXACT')
     OR (v_order_status = 'underpaid' AND p_result_code <> 'UNDERPAID')
     OR (v_order_status = 'overpaid' AND p_result_code <> 'OVERPAID') THEN
    RAISE EXCEPTION 'Attested payment classification does not match raw amounts';
  END IF;

  INSERT INTO bhrt_private.payment_attestation_uses(attestation_id, payment_id, expires_at)
  VALUES (p_attestation_id, p_payment_id, pg_catalog.to_timestamp(p_expires_at));
  UPDATE public.crypto_payments SET
    transfer_index = p_transfer_index,
    received_amount_raw = v_received_raw,
    confirmations = p_confirmations,
    status = v_payment_status,
    verification_note = CASE WHEN v_order_status = 'verified'
      THEN pg_catalog.format('Signed %s %s evidence verified; awaiting admin approval', v_payment.network, v_payment.asset)
      ELSE pg_catalog.format('Signed %s %s evidence classified as %s; admin review required', v_payment.network, v_payment.asset, v_order_status) END,
    updated_at = pg_catalog.now()
  WHERE id = v_payment.id AND status = 'pending_verification';
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
  UPDATE public.purchase_orders SET status = v_order_status, updated_at = pg_catalog.now()
  WHERE id = v_order.id AND status = 'payment_submitted';
  IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
  RETURN pg_catalog.jsonb_build_object('success', true, 'payment_id', v_payment.id, 'order_id', v_order.id,
    'status', v_order_status, 'payment_status', v_payment_status);
END;
$function$;
ALTER FUNCTION public.finalize_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) OWNER TO postgres;

-- 7. Signed rejection path for conclusive on-chain verification failures.
CREATE OR REPLACE FUNCTION public.reject_bhrt_multichain_payment_attestation(
  p_key_id text, p_attestation_id uuid, p_payment_id uuid, p_tx_hash text,
  p_chain_id bigint, p_token_contract text, p_sender text, p_recipient text,
  p_receipt_status integer, p_reason_code text, p_confirmations integer,
  p_block_hash text, p_issued_at bigint, p_expires_at bigint, p_signature text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_payment public.crypto_payments%ROWTYPE;
  v_order public.purchase_orders%ROWTYPE;
  v_config public.payment_network_config%ROWTYPE;
  v_now bigint := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint;
  v_expected_chain bigint;
  v_message text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  IF p_key_id IS NULL OR p_attestation_id IS NULL OR p_payment_id IS NULL
     OR p_tx_hash IS NULL OR p_chain_id IS NULL OR p_token_contract IS NULL
     OR p_sender IS NULL OR p_recipient IS NULL OR p_receipt_status IS NULL
     OR p_reason_code IS NULL OR p_confirmations IS NULL OR p_block_hash IS NULL
     OR p_issued_at IS NULL OR p_expires_at IS NULL OR p_signature IS NULL THEN
    RAISE EXCEPTION 'Rejection attestation fields are required';
  END IF;
  IF p_reason_code NOT IN (
    'transaction_failed', 'wrong_sender', 'wrong_recipient', 'wrong_token_contract',
    'wrong_asset_contract', 'matching_transfer_not_found', 'ambiguous_matching_transfers',
    'ambiguous_matching_outputs', 'zero_amount', 'transaction_contract_missing',
    'invalid_native_amount', 'invalid_output_amount'
  ) THEN
    RAISE EXCEPTION 'Non-conclusive or unsupported rejection reason';
  END IF;
  IF p_receipt_status NOT IN (0, 1)
     OR p_confirmations < 0
     OR p_block_hash !~* '^(0x)?[0-9a-f]{64}$'
     OR p_issued_at > v_now + 30 OR p_expires_at <= v_now
     OR p_expires_at <= p_issued_at OR p_expires_at - p_issued_at > 300 THEN
    RAISE EXCEPTION 'Rejection attestation evidence is invalid or expired';
  END IF;

  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'pending_verification'
     OR lower(v_payment.tx_hash) IS DISTINCT FROM lower(p_tx_hash) THEN
    RAISE EXCEPTION 'Payment changed before rejection finalization';
  END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status <> 'payment_submitted' THEN
    RAISE EXCEPTION 'Order changed before rejection finalization';
  END IF;
  SELECT * INTO STRICT v_config FROM public.payment_network_config
  WHERE network = v_payment.network AND asset = v_payment.asset AND enabled = true;
  v_expected_chain := CASE v_payment.network
    WHEN 'BSC' THEN 56 WHEN 'ETHEREUM' THEN 1 WHEN 'TRON' THEN 728126428 WHEN 'BITCOIN' THEN 0 ELSE -1 END;
  IF p_chain_id <> v_expected_chain THEN
    RAISE EXCEPTION 'Rejection chain ID does not match payment network';
  END IF;
  IF NOT bhrt_private.addresses_match(v_payment.network, p_sender, COALESCE(v_payment.payment_sender_wallet, v_payment.buyer_wallet))
     OR NOT bhrt_private.addresses_match(v_payment.network, p_recipient, v_payment.receiving_address)
     OR NOT (
       (v_config.token_contract IS NULL AND p_token_contract = 'native')
       OR (v_config.token_contract IS NOT NULL AND bhrt_private.addresses_match(v_payment.network, p_token_contract, v_config.token_contract))
     ) THEN
    RAISE EXCEPTION 'Rejection identity fields do not match payment';
  END IF;

  v_message := pg_catalog.concat_ws('|',
    'bhrt-payment-rejection-v1', p_key_id, p_attestation_id::text,
    p_payment_id::text, pg_catalog.lower(p_tx_hash), p_chain_id::text,
    pg_catalog.lower(p_token_contract), pg_catalog.lower(p_sender), pg_catalog.lower(p_recipient),
    p_receipt_status::text, p_reason_code,
    p_confirmations::text, pg_catalog.lower(p_block_hash), p_issued_at::text, p_expires_at::text
  );
  IF NOT bhrt_private.verify_payment_attestation_mac(p_key_id, v_message, p_signature) THEN
    RAISE EXCEPTION 'Invalid payment rejection attestation';
  END IF;

  INSERT INTO bhrt_private.payment_attestation_uses(attestation_id, payment_id, expires_at)
  VALUES (p_attestation_id, p_payment_id, pg_catalog.to_timestamp(p_expires_at));
  UPDATE public.crypto_payments SET
    confirmations = GREATEST(confirmations, p_confirmations),
    status = 'rejected',
    verification_note = pg_catalog.format('On-chain verification rejected (%s %s): %s', v_payment.network, v_payment.asset, p_reason_code),
    updated_at = pg_catalog.now()
  WHERE id = v_payment.id AND status = 'pending_verification';
  UPDATE public.purchase_orders SET status = 'rejected', updated_at = pg_catalog.now()
  WHERE id = v_order.id AND status = 'payment_submitted';
  RETURN pg_catalog.jsonb_build_object('success', true, 'payment_id', v_payment.id, 'order_id', v_order.id,
    'status', 'rejected', 'reason', p_reason_code);
END;
$function$;
ALTER FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) OWNER TO postgres;

-- 8. CRITICAL FIX: Allow finalize_bhrt_delivery_attestation to confirm/fail BSC BHRT
--    deliveries for ALL six approved payment methods (not just BSC USDT).
CREATE OR REPLACE FUNCTION public.finalize_bhrt_delivery_attestation(
  p_key_id text, p_attestation_id uuid, p_outcome text, p_delivery_id uuid,
  p_tx_hash text, p_chain_id bigint, p_contract text, p_treasury text,
  p_destination text, p_amount_raw text, p_receipt_status integer,
  p_result_code text, p_confirmations integer, p_block_hash text,
  p_issued_at bigint, p_expires_at bigint, p_signature text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_delivery public.token_deliveries%ROWTYPE;
  v_allocation public.bhrt_allocations%ROWTYPE;
  v_payment public.crypto_payments%ROWTYPE;
  v_order public.purchase_orders%ROWTYPE;
  v_now bigint := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint;
  v_receiving_wallet text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  IF p_key_id IS NULL OR p_attestation_id IS NULL OR p_outcome IS NULL
     OR p_delivery_id IS NULL OR p_tx_hash IS NULL OR p_chain_id IS NULL
     OR p_contract IS NULL OR p_treasury IS NULL OR p_destination IS NULL
     OR p_amount_raw IS NULL OR p_receipt_status IS NULL OR p_result_code IS NULL
     OR p_confirmations IS NULL OR p_block_hash IS NULL OR p_issued_at IS NULL
     OR p_expires_at IS NULL OR p_signature IS NULL THEN
    RAISE EXCEPTION 'Attestation fields are required';
  END IF;
  IF p_chain_id <> 56 OR pg_catalog.lower(p_contract) <> '0x8e5d54b988062f962bb6e353044df73c91cb088f'
     OR p_confirmations < 12 OR p_issued_at > v_now + 30
     OR p_expires_at <= v_now OR p_expires_at <= p_issued_at
     OR p_expires_at - p_issued_at > 300 THEN
    RAISE EXCEPTION 'Attestation evidence is invalid or expired';
  END IF;
  IF NOT bhrt_private.verify_delivery_attestation_mac(
    p_key_id, p_attestation_id, p_outcome, p_delivery_id, p_tx_hash,
    p_chain_id, p_contract, p_treasury, p_destination, p_amount_raw,
    p_receipt_status, p_result_code, p_confirmations, p_block_hash,
    p_issued_at, p_expires_at, p_signature
  ) THEN RAISE EXCEPTION 'Invalid delivery attestation'; END IF;

  SELECT * INTO v_delivery FROM public.token_deliveries WHERE id = p_delivery_id FOR UPDATE;
  IF NOT FOUND OR v_delivery.status <> 'submitted'
     OR v_delivery.network <> 'BSC'
     OR pg_catalog.lower(v_delivery.tx_hash) IS DISTINCT FROM pg_catalog.lower(p_tx_hash)
     OR pg_catalog.lower(v_delivery.destination_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination) THEN
    RAISE EXCEPTION 'Delivery changed before attestation finalization';
  END IF;
  SELECT * INTO v_allocation FROM public.bhrt_allocations WHERE id = v_delivery.allocation_id FOR UPDATE;
  IF NOT FOUND OR p_amount_raw::numeric <> v_allocation.bhrt_amount_raw
     OR p_amount_raw::numeric <= 0
     OR v_allocation.bhrt_amount_raw <> pg_catalog.trunc(v_allocation.bhrt_amount_raw)
     OR pg_catalog.lower(v_allocation.buyer_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination) THEN
    RAISE EXCEPTION 'Attested token amount does not match the allocation';
  END IF;
  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = v_allocation.payment_id FOR UPDATE;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_allocation.order_id FOR UPDATE;
  v_receiving_wallet := COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet);

  IF v_payment.id IS NULL OR v_order.id IS NULL
     OR v_payment.order_id IS DISTINCT FROM v_order.id
     OR v_payment.network IS DISTINCT FROM v_order.payment_network
     OR v_payment.asset IS DISTINCT FROM v_order.payment_asset
     OR NOT (
       (v_payment.network = 'BSC' AND v_payment.asset IN ('USDT', 'BNB'))
       OR (v_payment.network = 'TRON' AND v_payment.asset IN ('USDT', 'TRX'))
       OR (v_payment.network = 'ETHEREUM' AND v_payment.asset = 'ETH')
       OR (v_payment.network = 'BITCOIN' AND v_payment.asset = 'BTC')
     )
     OR pg_catalog.lower(v_receiving_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination)
     OR v_payment.status <> 'delivery_pending'
     OR v_order.status <> 'delivery_pending' THEN
    RAISE EXCEPTION 'Payment or order changed before attestation finalization';
  END IF;

  IF p_outcome = 'confirmed' THEN
    IF p_receipt_status <> 1 OR p_result_code <> 'SUCCESS' THEN
      RAISE EXCEPTION 'Confirmation requires a successful matching receipt';
    END IF;
  ELSIF p_outcome = 'failed' THEN
    IF NOT ((p_receipt_status = 0 AND p_result_code = 'REVERTED')
            OR (p_receipt_status = 1 AND p_result_code = 'INVALID_TRANSFER')) THEN
      RAISE EXCEPTION 'Failure requires conclusive failed delivery evidence';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported attestation outcome';
  END IF;

  INSERT INTO bhrt_private.delivery_attestation_uses
    (attestation_id, delivery_id, outcome, expires_at)
  VALUES (p_attestation_id, p_delivery_id, p_outcome, pg_catalog.to_timestamp(p_expires_at));

  IF p_outcome = 'confirmed' THEN
    UPDATE public.token_deliveries SET status = 'confirmed'
      WHERE id = v_delivery.id AND status = 'submitted';
    IF NOT FOUND THEN RAISE EXCEPTION 'Delivery status changed'; END IF;
    UPDATE public.crypto_payments SET status = 'delivered', updated_at = pg_catalog.now()
      WHERE id = v_payment.id AND status = 'delivery_pending';
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
    UPDATE public.purchase_orders SET status = 'delivered', updated_at = pg_catalog.now()
      WHERE id = v_order.id AND status = 'delivery_pending';
    IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
    RETURN pg_catalog.jsonb_build_object('success', true, 'status', 'delivered');
  END IF;

  UPDATE public.token_deliveries SET status = 'failed'
    WHERE id = v_delivery.id AND status = 'submitted';
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery status changed'; END IF;
  RETURN pg_catalog.jsonb_build_object('success', true, 'status', 'failed');
END;
$function$;
ALTER FUNCTION public.finalize_bhrt_delivery_attestation(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) OWNER TO postgres;

-- 9. Enrich get_bhrt_order_status for full checkout status tracking.
CREATE OR REPLACE FUNCTION public.get_bhrt_order_status(p_order_id uuid, p_bhrt_receiving_wallet text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_order public.purchase_orders%ROWTYPE;
  v_config public.payment_network_config%ROWTYPE;
  v_payments jsonb;
  v_deliveries jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders
  WHERE id = p_order_id AND lower(COALESCE(bhrt_receiving_wallet, buyer_wallet)) = lower(p_bhrt_receiving_wallet);
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  SELECT * INTO v_config FROM public.payment_network_config
  WHERE network = v_order.payment_network AND asset = v_order.payment_asset;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'payment_id', cp.id, 'network', cp.network, 'asset', cp.asset, 'tx_hash', cp.tx_hash,
    'transfer_index', cp.transfer_index,
    'payment_sender_wallet', COALESCE(cp.payment_sender_wallet, v_order.payment_sender_wallet, cp.buyer_wallet),
    'status', cp.status, 'confirmations', cp.confirmations,
    'received_amount_raw', cp.received_amount_raw::text,
    'expected_amount_raw', cp.expected_amount_raw::text,
    'verification_note', cp.verification_note,
    'created_at', cp.created_at, 'updated_at', cp.updated_at
  ) ORDER BY cp.created_at), '[]'::jsonb)
  INTO v_payments FROM public.crypto_payments cp WHERE cp.order_id = v_order.id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'delivery_id', td.id, 'network', td.network, 'destination_wallet', td.destination_wallet,
    'tx_hash', td.tx_hash, 'status', td.status, 'created_at', td.created_at
  ) ORDER BY td.created_at), '[]'::jsonb)
  INTO v_deliveries
  FROM public.token_deliveries td
  JOIN public.bhrt_allocations a ON a.id = td.allocation_id
  WHERE a.order_id = v_order.id;
  RETURN jsonb_build_object(
    'order', jsonb_build_object(
      'id', v_order.id, 'status', v_order.status,
      'network', v_order.payment_network, 'asset', v_order.payment_asset,
      'bhrt_receiving_wallet', COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet),
      'payment_sender_wallet', COALESCE(v_order.payment_sender_wallet, v_order.buyer_wallet),
      'receiving_address', v_order.receiving_address_snapshot,
      'base_bhrt', v_order.bhrt_quantity::text, 'bonus_bhrt', v_order.bonus_bhrt::text,
      'bonus_percent', v_order.bonus_percent,
      'subtotal_usdt', v_order.subtotal_usdt::text,
      'total_bhrt', v_order.total_bhrt::text,
      'expected_amount', v_order.expected_payment_amount::text,
      'expected_payment_amount_raw', v_order.expected_payment_amount_raw::text,
      'asset_to_usdt_rate', v_order.asset_to_usdt_rate::text,
      'exchange_rate_updated_at', v_order.exchange_rate_updated_at,
      'exchange_rate_provider', v_order.exchange_rate_provider,
      'decimals', v_config.decimals,
      'min_confirmations', v_config.min_confirmations,
      'quote_expires_at', v_order.quote_expires_at
    ),
    'payments', v_payments, 'deliveries', v_deliveries
  );
END;
$function$;
ALTER FUNCTION public.get_bhrt_order_status(uuid, text) OWNER TO postgres;

-- 10. Include non-secret payment_network_config summary in admin_get_presale_dashboard.
CREATE OR REPLACE FUNCTION public.admin_get_presale_dashboard()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN RAISE EXCEPTION 'Admin access denied'; END IF;
  RETURN jsonb_build_object(
    'payment_methods', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'network', network, 'asset', asset, 'receiving_address', receiving_address,
      'token_contract', token_contract, 'decimals', decimals,
      'min_confirmations', min_confirmations, 'enabled', enabled
    ) ORDER BY network, asset) FROM public.payment_network_config), '[]'::jsonb),
    'payments', COALESCE((SELECT jsonb_agg(
      jsonb_set(jsonb_set(to_jsonb(x), '{received_amount_raw}', COALESCE(to_jsonb(x.received_amount_raw::text), 'null'::jsonb)),
        '{expected_amount_raw}', COALESCE(to_jsonb(x.expected_amount_raw::text), 'null'::jsonb)))
      FROM (SELECT * FROM public.crypto_payments ORDER BY created_at DESC LIMIT 200) x), '[]'::jsonb),
    'orders', COALESCE((SELECT jsonb_agg(
      jsonb_set(to_jsonb(x), '{expected_payment_amount_raw}', COALESCE(to_jsonb(x.expected_payment_amount_raw::text), 'null'::jsonb)))
      FROM (SELECT * FROM public.purchase_orders ORDER BY created_at DESC LIMIT 200) x), '[]'::jsonb),
    'allocations', COALESCE((SELECT jsonb_agg(
      jsonb_set(to_jsonb(x), '{bhrt_amount_raw}', COALESCE(to_jsonb(x.bhrt_amount_raw::text), 'null'::jsonb)))
      FROM (SELECT * FROM public.bhrt_allocations ORDER BY created_at DESC LIMIT 200) x), '[]'::jsonb),
    'deliveries', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT d.*, a.payment_id, a.order_id, a.buyer_wallet, a.bhrt_amount_raw::text AS bhrt_amount_raw
      FROM public.token_deliveries d JOIN public.bhrt_allocations a ON a.id = d.allocation_id
      ORDER BY d.created_at DESC LIMIT 200
    ) x), '[]'::jsonb),
    'reviews', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT * FROM public.admin_reviews ORDER BY created_at DESC LIMIT 200) x), '[]'::jsonb)
  );
END;
$function$;
ALTER FUNCTION public.admin_get_presale_dashboard() OWNER TO postgres;

-- 11. Align ownership & least-privilege EXECUTE grants on all multichain RPCs.
ALTER FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) OWNER TO postgres;
ALTER FUNCTION public.get_bhrt_public_payment_methods() OWNER TO postgres;

REVOKE ALL ON FUNCTION public.create_bhrt_multichain_order_checkout(text, text, numeric, text, text, numeric, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_bhrt_multichain_order_checkout(text, text, numeric, text, text, numeric, timestamptz, text) TO service_role;
REVOKE ALL ON FUNCTION public.submit_bhrt_multichain_payment(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_bhrt_multichain_payment(uuid, text, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.get_bhrt_multichain_payment_verification_context(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_multichain_payment_verification_context(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.record_bhrt_payment_verification_attempt(uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_bhrt_payment_verification_attempt(uuid, integer, text) TO service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) TO service_role;
REVOKE ALL ON FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) TO service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_delivery_attestation(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_bhrt_delivery_attestation(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) TO service_role;
REVOKE ALL ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.get_bhrt_public_payment_methods() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_public_payment_methods() TO service_role;
REVOKE ALL ON FUNCTION public.get_bhrt_order_status(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_order_status(uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.admin_get_presale_dashboard() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_presale_dashboard() TO authenticated;

COMMIT;
