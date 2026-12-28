-- Prepared against the verified production schema inventory supplied for review.
-- Do not apply to production without explicit approval and deployment planning.
-- Public-facing application reads and writes use SECURITY DEFINER RPCs.
-- Direct app-role privileges on the six workflow tables are revoked below;
-- this migration does not alter RLS policies.

-- pgcrypto is a prerequisite, not something this workflow migration should
-- install or relocate. The verifier calls extensions.hmac explicitly.
DO $extension_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pgcrypto' AND n.nspname = 'extensions'
  ) THEN
    RAISE EXCEPTION 'pgcrypto must be installed in the extensions schema for delivery attestation verification';
  END IF;
END;
$extension_check$;

-- The production column currently defaults to the retired price. Updating the
-- default affects future inserts only; existing purchase orders are untouched.
ALTER TABLE public.purchase_orders
  ALTER COLUMN base_price_usdt_per_1000 SET DEFAULT 0.27778;

-- Preserve the existing order RPC contract while validating exact 18-decimal
-- quantities and ensuring every quoted BHRT amount is representable on-chain.
CREATE OR REPLACE FUNCTION public.create_bhrt_purchase_order(
  p_buyer_wallet text,
  p_bhrt_quantity numeric,
  p_network text,
  p_asset text,
  p_asset_to_usdt_rate numeric
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_config record;
  v_subtotal numeric;
  v_bonus_percent numeric;
  v_bonus numeric;
  v_total numeric;
  v_payment_amount numeric;
  v_payment_raw numeric;
  v_reserved_bhrt numeric;
  v_order_id uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  IF p_buyer_wallet IS NULL OR trim(p_buyer_wallet) !~* '^0x[a-f0-9]{40}$' THEN RAISE EXCEPTION 'Invalid buyer wallet'; END IF;
  IF p_bhrt_quantity IS NULL OR p_bhrt_quantity <= 0 OR p_bhrt_quantity > 400000000
     OR scale(p_bhrt_quantity) > 18 OR p_bhrt_quantity <> round(p_bhrt_quantity, 18) THEN
    RAISE EXCEPTION 'Invalid BHRT quantity';
  END IF;
  IF p_network IS DISTINCT FROM 'BSC' OR p_asset IS DISTINCT FROM 'USDT'
     OR p_asset_to_usdt_rate IS DISTINCT FROM 1::numeric THEN
    RAISE EXCEPTION 'Only fixed-price BSC USDT orders are supported';
  END IF;
  SELECT * INTO v_config FROM public.payment_network_config
    WHERE network = p_network AND asset = p_asset AND enabled = true LIMIT 1;
  IF NOT FOUND OR v_config.receiving_address IS NULL OR v_config.decimals IS NULL THEN
    RAISE EXCEPTION 'Payment method unavailable';
  END IF;
  IF p_asset = 'USDT' AND p_asset_to_usdt_rate <> 1 THEN RAISE EXCEPTION 'USDT rate must equal 1'; END IF;
  IF p_asset = 'USDT' AND v_config.decimals <> 18 THEN RAISE EXCEPTION 'BSC USDT must use 18 decimals'; END IF;
  v_subtotal := (p_bhrt_quantity / 1000) * 0.27778;
  IF v_subtotal > 100 THEN v_bonus_percent := 10;
  ELSIF v_subtotal > 50 THEN v_bonus_percent := 5;
  ELSE v_bonus_percent := 0;
  END IF;
  v_total := round(p_bhrt_quantity + (p_bhrt_quantity * v_bonus_percent / 100), 18);
  v_bonus := v_total - p_bhrt_quantity;
  IF v_total > 400000000 THEN
    RAISE EXCEPTION 'Bonus-inclusive BHRT quantity exceeds the presale allocation cap';
  END IF;
  v_payment_amount := v_subtotal / p_asset_to_usdt_rate;
  v_payment_raw := round(v_payment_amount * power(10::numeric, v_config.decimals));
  IF v_payment_raw <= 0 THEN RAISE EXCEPTION 'Payment amount is below the minimum raw USDT unit'; END IF;
  -- Keep the stored/display decimal quote exactly equivalent to the raw amount.
  v_payment_amount := v_payment_raw / power(10::numeric, v_config.decimals);

  -- Serialize every quote against the global inventory calculation. The same
  -- transaction lock is acquired by approval before it can allocate tokens.
  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);
  SELECT
    COALESCE((
      SELECT sum(po.total_bhrt::numeric)
      FROM public.purchase_orders AS po
      WHERE po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
         OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now()))
    ), 0)
    + COALESCE((
      SELECT sum(a.bhrt_amount_raw::numeric / 1000000000000000000::numeric)
      FROM public.bhrt_allocations AS a
      WHERE a.order_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM public.purchase_orders AS po
           WHERE po.id = a.order_id
             AND (po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
               OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now())))
         )
    ), 0)
  INTO v_reserved_bhrt;
  IF v_reserved_bhrt + v_total > 400000000 THEN
    RAISE EXCEPTION 'Insufficient BHRT presale allocation remaining';
  END IF;

  INSERT INTO public.purchase_orders (
    buyer_wallet, bhrt_quantity, base_price_usdt_per_1000, subtotal_usdt, bonus_percent, bonus_bhrt, total_bhrt,
    payment_network, payment_asset, expected_payment_amount, expected_payment_amount_raw,
    asset_to_usdt_rate, receiving_address_snapshot, quote_expires_at
  ) VALUES (
    trim(p_buyer_wallet), p_bhrt_quantity, 0.27778::numeric, v_subtotal, v_bonus_percent, v_bonus, v_total,
    p_network, p_asset, v_payment_amount, v_payment_raw, p_asset_to_usdt_rate,
    v_config.receiving_address, now() + interval '30 minutes'
  ) RETURNING id INTO v_order_id;
  RETURN v_order_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_bhrt_purchase_order_checkout(
  p_buyer_wallet text,
  p_bhrt_quantity numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_order_id uuid;
  v_order public.purchase_orders%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;
  IF p_bhrt_quantity IS NULL OR p_bhrt_quantity <= 0 OR p_bhrt_quantity > 400000000
     OR scale(p_bhrt_quantity) > 18 OR p_bhrt_quantity <> round(p_bhrt_quantity, 18) THEN
    RAISE EXCEPTION 'Invalid BHRT quantity';
  END IF;
  v_order_id := public.create_bhrt_purchase_order(
    p_buyer_wallet, p_bhrt_quantity, 'BSC', 'USDT', 1
  );
  SELECT * INTO STRICT v_order FROM public.purchase_orders WHERE id = v_order_id;
  v_order.total_bhrt := round(v_order.total_bhrt, 18);
  v_order.bonus_bhrt := v_order.total_bhrt - v_order.bhrt_quantity;
  UPDATE public.purchase_orders SET total_bhrt = v_order.total_bhrt, bonus_bhrt = v_order.bonus_bhrt,
    updated_at = now() WHERE id = v_order.id;
  RETURN jsonb_build_object(
    'order_id', v_order.id,
    'quote', jsonb_build_object(
      'bhrt_quantity', v_order.total_bhrt::text,
      'base_bhrt_quantity', v_order.bhrt_quantity::text,
      'bonus_bhrt', v_order.bonus_bhrt::text,
      'bonus_percent', v_order.bonus_percent,
      'expected_payment_amount', v_order.expected_payment_amount,
      'expected_payment_amount_raw', v_order.expected_payment_amount_raw::text,
      'receiving_address', v_order.receiving_address_snapshot,
      'quote_expires_at', v_order.quote_expires_at,
      'payment_network', v_order.payment_network,
      'payment_asset', v_order.payment_asset
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_bhrt_payment(
  p_order_id uuid,
  p_buyer_wallet text,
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
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  IF p_buyer_wallet IS NULL OR p_tx_hash IS NULL OR p_buyer_wallet !~* '^0x[a-f0-9]{40}$' OR p_tx_hash !~* '^0x[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid wallet or transaction hash';
  END IF;
  -- Use the global inventory lock before locking the order row. A quote cannot
  -- miss an in-flight, unexpired pending_payment -> payment_submitted transition.
  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  IF v_order.status <> 'pending_payment' THEN RAISE EXCEPTION 'Order is not awaiting payment'; END IF;
  IF v_order.quote_expires_at <= now() THEN RAISE EXCEPTION 'Order has expired'; END IF;
  IF v_order.payment_network <> 'BSC' OR v_order.payment_asset <> 'USDT' THEN
    RAISE EXCEPTION 'Only BSC USDT is supported';
  END IF;
  IF lower(v_order.buyer_wallet) <> lower(p_buyer_wallet) THEN RAISE EXCEPTION 'Buyer wallet mismatch'; END IF;
  SELECT * INTO v_config FROM public.payment_network_config
    WHERE network = 'BSC' AND asset = 'USDT' AND enabled = true FOR SHARE;
  IF NOT FOUND OR v_config.receiving_address IS DISTINCT FROM v_order.receiving_address_snapshot THEN
    RAISE EXCEPTION 'BSC USDT is unavailable or payment address changed';
  END IF;
  INSERT INTO public.crypto_payments (
    order_id, buyer_wallet, network, asset, tx_hash, transfer_index,
    received_amount_raw, expected_amount_raw, receiving_address,
    confirmations, status, verification_note
  ) VALUES (
    v_order.id, v_order.buyer_wallet, 'BSC', 'USDT', lower(p_tx_hash), 0,
    0, v_order.expected_payment_amount_raw, v_order.receiving_address_snapshot,
    0, 'pending_verification', 'Submission received; independent blockchain verification pending'
  ) RETURNING id INTO v_payment_id;
  UPDATE public.purchase_orders SET status = 'payment_submitted', updated_at = now() WHERE id = v_order.id;
  RETURN jsonb_build_object('payment_id', v_payment_id, 'order_id', v_order.id, 'status', 'pending_verification');
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_bhrt_payment_verification_context(p_payment_id uuid)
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
  SELECT * INTO v_payment FROM public.crypto_payments
    WHERE id = p_payment_id AND network = 'BSC' AND asset = 'USDT' FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'pending_verification' THEN RAISE EXCEPTION 'Payment is not pending verification'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  SELECT * INTO v_config FROM public.payment_network_config WHERE network = 'BSC' AND asset = 'USDT';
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

CREATE OR REPLACE FUNCTION public.admin_get_presale_dashboard()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN RAISE EXCEPTION 'Admin access denied'; END IF;
  RETURN jsonb_build_object(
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

CREATE OR REPLACE FUNCTION public.admin_review_bhrt_payment(
  p_payment_id uuid,
  p_decision text,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_payment public.crypto_payments%ROWTYPE;
  v_order public.purchase_orders%ROWTYPE;
  v_allocation_id uuid;
  v_bhrt_raw numeric;
  v_reserved_bhrt numeric;
  v_note text := NULLIF(trim(COALESCE(p_note, '')), '');
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN RAISE EXCEPTION 'Admin access denied'; END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'Invalid review decision'; END IF;
  IF length(COALESCE(p_note, '')) > 500 THEN RAISE EXCEPTION 'Review note is too long'; END IF;
  IF p_decision = 'rejected' AND v_note IS NULL THEN RAISE EXCEPTION 'A rejection note is required'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);
  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.order_id IS NULL THEN RAISE EXCEPTION 'Payment not found'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;

  IF p_decision = 'approved' THEN
    IF v_payment.network <> 'BSC' OR v_payment.asset <> 'USDT'
      OR v_payment.status <> 'verified' OR v_order.status <> 'verified'
      OR v_payment.received_amount_raw <> v_payment.expected_amount_raw
      OR v_payment.expected_amount_raw <> v_order.expected_payment_amount_raw THEN
      RAISE EXCEPTION 'Only exact verified BSC USDT payments can be approved';
    END IF;
    v_bhrt_raw := v_order.total_bhrt * 1000000000000000000;
    IF v_bhrt_raw <> trunc(v_bhrt_raw) THEN RAISE EXCEPTION 'BHRT allocation is not an integer token unit'; END IF;
    IF v_order.total_bhrt > 400000000 THEN
      RAISE EXCEPTION 'Bonus-inclusive BHRT allocation exceeds the presale cap';
    END IF;
    SELECT
      COALESCE((
        SELECT sum(po.total_bhrt::numeric)
        FROM public.purchase_orders AS po
        WHERE po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
           OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now()))
      ), 0)
      + COALESCE((
        SELECT sum(a.bhrt_amount_raw::numeric / 1000000000000000000::numeric)
        FROM public.bhrt_allocations AS a
        WHERE a.order_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM public.purchase_orders AS po
             WHERE po.id = a.order_id
               AND (po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
                 OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now())))
           )
      ), 0)
    INTO v_reserved_bhrt;
    IF v_reserved_bhrt > 400000000 THEN
      RAISE EXCEPTION 'Existing reservations and allocations exceed the presale cap';
    END IF;
    INSERT INTO public.bhrt_allocations(payment_id, order_id, buyer_wallet, bhrt_amount_raw)
    VALUES (v_payment.id, v_order.id, v_order.buyer_wallet, v_bhrt_raw)
    RETURNING id INTO v_allocation_id;
    INSERT INTO public.token_deliveries(allocation_id, network, destination_wallet, status)
    VALUES (v_allocation_id, 'BSC', v_order.buyer_wallet, 'pending');
    UPDATE public.crypto_payments SET status = 'delivery_pending', updated_at = now() WHERE id = v_payment.id;
    UPDATE public.purchase_orders SET status = 'delivery_pending', updated_at = now() WHERE id = v_order.id;
  ELSE
    IF v_payment.status IN ('rejected', 'approved', 'delivery_pending', 'delivered')
      OR v_order.status IN ('rejected', 'delivery_pending', 'delivered') THEN
      RAISE EXCEPTION 'Payment can no longer be rejected';
    END IF;
    UPDATE public.crypto_payments SET status = 'rejected', verification_note = COALESCE(v_note, verification_note), updated_at = now() WHERE id = v_payment.id;
    UPDATE public.purchase_orders SET status = 'rejected', updated_at = now() WHERE id = v_order.id;
  END IF;
  INSERT INTO public.admin_reviews(payment_id, decision, admin_id, note)
  VALUES (v_payment.id, p_decision, auth.uid(), v_note);
  RETURN jsonb_build_object('success', true, 'decision', p_decision, 'allocation_id', v_allocation_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_get_bhrt_delivery_context(p_delivery_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_delivery public.token_deliveries%ROWTYPE;
  v_allocation public.bhrt_allocations%ROWTYPE;
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN RAISE EXCEPTION 'Admin access denied'; END IF;
  SELECT * INTO v_delivery FROM public.token_deliveries WHERE id = p_delivery_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery not found'; END IF;
  SELECT * INTO v_allocation FROM public.bhrt_allocations WHERE id = v_delivery.allocation_id;
  RETURN jsonb_build_object('delivery', to_jsonb(v_delivery), 'allocation', to_jsonb(v_allocation));
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_record_bhrt_delivery(p_delivery_id uuid, p_tx_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_delivery public.token_deliveries%ROWTYPE;
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN RAISE EXCEPTION 'Admin access denied'; END IF;
  IF p_tx_hash !~* '^0x[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid transaction hash'; END IF;
  UPDATE public.token_deliveries SET tx_hash = lower(p_tx_hash), status = 'submitted'
  WHERE id = p_delivery_id AND status IN ('pending', 'failed') RETURNING * INTO v_delivery;
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery is not available for submission'; END IF;
  RETURN jsonb_build_object('success', true, 'delivery_id', v_delivery.id, 'status', v_delivery.status);
END;
$function$;

-- A separate, unexposed schema holds the HMAC verification key and one-use
-- attestation IDs. Do not put this key in Supabase Vault: Supabase-managed
-- Vault currently grants service_role access. Provision matching 32-byte key
-- material into this table and the verifier's Edge secret through a reviewed
-- secret-handling procedure; never put the value in this migration or source.
CREATE SCHEMA bhrt_private AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA bhrt_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE bhrt_private.delivery_attestation_keys (
  key_id text PRIMARY KEY CHECK (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  key_material bytea NOT NULL CHECK (octet_length(key_material) = 32),
  active boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT pg_catalog.now(),
  accept_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CHECK (accept_until IS NULL OR accept_until > valid_from)
);
CREATE TABLE bhrt_private.delivery_attestation_uses (
  attestation_id uuid PRIMARY KEY,
  delivery_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('confirmed', 'failed')),
  used_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at timestamptz NOT NULL
);
CREATE TABLE bhrt_private.payment_attestation_uses (
  attestation_id uuid PRIMARY KEY,
  payment_id uuid NOT NULL,
  used_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at timestamptz NOT NULL
);
REVOKE ALL ON ALL TABLES IN SCHEMA bhrt_private FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA bhrt_private FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION bhrt_private.verify_payment_attestation_mac(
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
  v_supplied := extensions.decode(pg_catalog.lower(p_signature), 'hex');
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

-- Do not accept caller-supplied verification outcomes from the legacy RPC.
-- The Edge verifier now sends signed evidence to this database-checked path.
CREATE FUNCTION public.finalize_bhrt_payment_attestation(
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
  IF p_chain_id <> 56 OR pg_catalog.lower(p_token_contract) <> '0x55d398326f99059ff775485246999027b3197955'
     OR p_tx_hash !~* '^0x[0-9a-f]{64}$'
     OR p_sender !~* '^0x[0-9a-f]{40}$' OR p_recipient !~* '^0x[0-9a-f]{40}$'
     OR p_amount_raw !~ '^[0-9]+$' OR p_amount_raw::numeric <= 0
     OR p_transfer_index < 0 OR p_receipt_status <> 1
     OR p_block_hash !~* '^0x[0-9a-f]{64}$' OR p_confirmations < 1
     OR p_issued_at > v_now + 30 OR p_expires_at <= v_now
     OR p_expires_at <= p_issued_at OR p_expires_at - p_issued_at > 300 THEN
    RAISE EXCEPTION 'Payment attestation evidence is invalid or expired';
  END IF;
  IF p_result_code NOT IN ('EXACT', 'UNDERPAID', 'OVERPAID') THEN
    RAISE EXCEPTION 'Invalid payment result';
  END IF;

  v_message := pg_catalog.concat_ws('|',
    'bhrt-payment-attestation-v1', p_key_id, p_attestation_id::text,
    p_payment_id::text, pg_catalog.lower(p_tx_hash), p_chain_id::text,
    pg_catalog.lower(p_token_contract), pg_catalog.lower(p_sender),
    pg_catalog.lower(p_recipient), p_amount_raw, p_transfer_index::text,
    p_receipt_status::text, p_result_code, p_confirmations::text,
    pg_catalog.lower(p_block_hash), p_issued_at::text, p_expires_at::text
  );
  IF NOT bhrt_private.verify_payment_attestation_mac(p_key_id, v_message, p_signature) THEN
    RAISE EXCEPTION 'Invalid payment attestation';
  END IF;

  SELECT * INTO v_payment FROM public.crypto_payments
  WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'pending_verification'
     OR v_payment.network <> 'BSC' OR v_payment.asset <> 'USDT'
     OR pg_catalog.lower(v_payment.tx_hash) IS DISTINCT FROM pg_catalog.lower(p_tx_hash)
     OR pg_catalog.lower(v_payment.buyer_wallet) IS DISTINCT FROM pg_catalog.lower(p_sender)
     OR pg_catalog.lower(v_payment.receiving_address) IS DISTINCT FROM pg_catalog.lower(p_recipient) THEN
    RAISE EXCEPTION 'Payment changed before attestation finalization';
  END IF;
  SELECT * INTO v_order FROM public.purchase_orders
  WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status <> 'payment_submitted'
     OR v_order.payment_network <> 'BSC' OR v_order.payment_asset <> 'USDT'
     OR pg_catalog.lower(v_order.buyer_wallet) IS DISTINCT FROM pg_catalog.lower(p_sender)
     OR pg_catalog.lower(v_order.receiving_address_snapshot) IS DISTINCT FROM pg_catalog.lower(p_recipient) THEN
    RAISE EXCEPTION 'Order changed before attestation finalization';
  END IF;
  SELECT * INTO STRICT v_config FROM public.payment_network_config
  WHERE network = 'BSC' AND asset = 'USDT';
  IF pg_catalog.lower(v_config.token_contract) IS DISTINCT FROM pg_catalog.lower(p_token_contract)
     OR v_config.min_confirmations IS NULL OR v_config.min_confirmations < 1
     OR p_confirmations < v_config.min_confirmations THEN
    RAISE EXCEPTION 'Payment contract or confirmation count does not match configuration';
  END IF;

  v_expected_raw := v_order.expected_payment_amount_raw::numeric;
  v_received_raw := p_amount_raw::numeric;
  IF v_expected_raw IS NULL OR v_expected_raw <= 0
     OR v_payment.expected_amount_raw::numeric IS DISTINCT FROM v_expected_raw THEN
    RAISE EXCEPTION 'Invalid or inconsistent stored payment quote';
  END IF;
  IF v_received_raw = v_expected_raw THEN
    v_order_status := 'verified'; v_payment_status := 'verified';
  ELSIF v_received_raw < v_expected_raw THEN
    v_order_status := 'underpaid'; v_payment_status := 'pending_verification';
  ELSE
    v_order_status := 'overpaid'; v_payment_status := 'pending_verification';
  END IF;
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
      THEN 'Signed BSC USDT evidence verified; awaiting admin approval'
      ELSE pg_catalog.format('Signed BSC USDT evidence classified as %s; admin review required', v_order_status) END,
    updated_at = pg_catalog.now()
  WHERE id = v_payment.id AND status = 'pending_verification';
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
  UPDATE public.purchase_orders SET status = v_order_status, updated_at = pg_catalog.now()
  WHERE id = v_order.id AND status = 'payment_submitted';
  IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
  RETURN pg_catalog.jsonb_build_object(
    'success', true, 'payment_id', v_payment.id, 'order_id', v_order.id,
    'status', v_order_status, 'payment_status', v_payment_status
  );
END;
$function$;
ALTER FUNCTION public.finalize_bhrt_payment_attestation(
  text, uuid, uuid, text, bigint, text, text, text, text, integer,
  integer, text, integer, text, bigint, bigint, text
) OWNER TO postgres;

-- This verifier can only validate MACs. It never signs or returns key material.
-- pgcrypto must be available as extensions.hmac(bytea, bytea, text).
CREATE FUNCTION bhrt_private.verify_delivery_attestation_mac(
  p_key_id text,
  p_attestation_id uuid,
  p_outcome text,
  p_delivery_id uuid,
  p_tx_hash text,
  p_chain_id bigint,
  p_contract text,
  p_treasury text,
  p_destination text,
  p_amount_raw text,
  p_receipt_status integer,
  p_result_code text,
  p_confirmations integer,
  p_block_hash text,
  p_issued_at bigint,
  p_expires_at bigint,
  p_signature text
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
     OR p_confirmations < 1 OR p_issued_at IS NULL OR p_expires_at IS NULL THEN
    RETURN false;
  END IF;

  SELECT k.key_material INTO v_key
  FROM bhrt_private.delivery_attestation_keys AS k
  WHERE k.key_id = p_key_id AND k.active = true
    AND k.valid_from <= pg_catalog.clock_timestamp()
    AND (k.accept_until IS NULL OR k.accept_until > pg_catalog.clock_timestamp());
  IF NOT FOUND OR octet_length(v_key) <> 32 THEN RETURN false; END IF;

  -- The pipe-delimited fields are restricted above to UUIDs, hex, digits, and
  -- enumerated values, making this canonical encoding unambiguous.
  v_message := pg_catalog.concat_ws('|',
    'bhrt-delivery-attestation-v1', p_key_id, p_attestation_id::text,
    p_outcome, p_delivery_id::text, pg_catalog.lower(p_tx_hash),
    p_chain_id::text, pg_catalog.lower(p_contract), pg_catalog.lower(p_treasury),
    pg_catalog.lower(p_destination), p_amount_raw, p_receipt_status::text,
    p_result_code, p_confirmations::text, pg_catalog.lower(p_block_hash),
    p_issued_at::text, p_expires_at::text
  );
  v_expected := extensions.hmac(pg_catalog.convert_to(v_message, 'UTF8'), v_key, 'sha256');
  v_supplied := extensions.decode(pg_catalog.lower(p_signature), 'hex');
  IF pg_catalog.octet_length(v_expected) <> 32 OR pg_catalog.octet_length(v_supplied) <> 32 THEN
    RETURN false;
  END IF;
  -- Compare every byte instead of exiting on the first mismatch.
  FOR v_i IN 0..31 LOOP
    v_diff := v_diff | (pg_catalog.get_byte(v_expected, v_i) # pg_catalog.get_byte(v_supplied, v_i));
  END LOOP;
  RETURN v_diff = 0;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$function$;
ALTER FUNCTION bhrt_private.verify_delivery_attestation_mac(
  text, uuid, text, uuid, text, bigint, text, text, text, text,
  integer, text, integer, text, bigint, bigint, text
) OWNER TO postgres;
REVOKE ALL ON FUNCTION bhrt_private.verify_delivery_attestation_mac(
  text, uuid, text, uuid, text, bigint, text, text, text, text,
  integer, text, integer, text, bigint, bigint, text
) FROM PUBLIC, anon, authenticated, service_role;

-- One RPC verifies the signed evidence, locks and rechecks the current rows,
-- consumes the attestation ID, and changes all related statuses atomically.
CREATE FUNCTION public.finalize_bhrt_delivery_attestation(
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

  SELECT * INTO v_delivery FROM public.token_deliveries
  WHERE id = p_delivery_id FOR UPDATE;
  IF NOT FOUND OR v_delivery.status <> 'submitted'
     OR v_delivery.network <> 'BSC'
     OR pg_catalog.lower(v_delivery.tx_hash) IS DISTINCT FROM pg_catalog.lower(p_tx_hash)
     OR pg_catalog.lower(v_delivery.destination_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination) THEN
    RAISE EXCEPTION 'Delivery changed before attestation finalization';
  END IF;
  SELECT * INTO v_allocation FROM public.bhrt_allocations
  WHERE id = v_delivery.allocation_id FOR UPDATE;
  IF NOT FOUND OR p_amount_raw::numeric <> v_allocation.bhrt_amount_raw
     OR p_amount_raw::numeric <= 0
     OR v_allocation.bhrt_amount_raw <> pg_catalog.trunc(v_allocation.bhrt_amount_raw)
     OR pg_catalog.lower(v_allocation.buyer_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination) THEN
    RAISE EXCEPTION 'Attested token amount does not match the allocation';
  END IF;
  SELECT * INTO v_payment FROM public.crypto_payments
  WHERE id = v_allocation.payment_id FOR UPDATE;
  SELECT * INTO v_order FROM public.purchase_orders
  WHERE id = v_allocation.order_id FOR UPDATE;
  IF v_payment.id IS NULL OR v_order.id IS NULL
     OR v_payment.order_id IS DISTINCT FROM v_order.id
     OR v_payment.network <> 'BSC' OR v_payment.asset <> 'USDT'
     OR v_order.payment_network <> 'BSC' OR v_order.payment_asset <> 'USDT'
     OR pg_catalog.lower(v_order.buyer_wallet) IS DISTINCT FROM pg_catalog.lower(p_destination)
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
  VALUES (p_attestation_id, p_delivery_id, p_outcome,
          pg_catalog.to_timestamp(p_expires_at));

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
ALTER FUNCTION public.finalize_bhrt_delivery_attestation(
  text, uuid, text, uuid, text, bigint, text, text, text, text,
  integer, text, integer, text, bigint, bigint, text
) OWNER TO postgres;

-- Retain the old signatures for compatibility, but make them unusable. These
-- RPCs accepted service-role claims without evidence and must never remain an
-- alternate confirmation or failure path.
CREATE OR REPLACE FUNCTION public.fail_bhrt_delivery_verification(p_delivery_id uuid, p_tx_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$ BEGIN RAISE EXCEPTION 'Signed delivery attestation required'; END; $function$;
CREATE OR REPLACE FUNCTION public.admin_confirm_bhrt_delivery(p_delivery_id uuid, p_tx_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$ BEGIN RAISE EXCEPTION 'Signed delivery attestation required'; END; $function$;

-- SECURITY DEFINER routines must have the same trusted owner that retains
-- access to workflow tables after direct API-role grants are revoked.
ALTER FUNCTION public.create_bhrt_purchase_order(text, numeric, text, text, numeric) OWNER TO postgres;
ALTER FUNCTION public.create_bhrt_purchase_order_checkout(text, numeric) OWNER TO postgres;
ALTER FUNCTION public.submit_bhrt_payment(uuid, text, text) OWNER TO postgres;
ALTER FUNCTION public.get_bhrt_payment_verification_context(uuid) OWNER TO postgres;
ALTER FUNCTION public.admin_get_presale_dashboard() OWNER TO postgres;
ALTER FUNCTION public.admin_review_bhrt_payment(uuid, text, text) OWNER TO postgres;
ALTER FUNCTION public.admin_get_bhrt_delivery_context(uuid) OWNER TO postgres;
ALTER FUNCTION public.admin_record_bhrt_delivery(uuid, text) OWNER TO postgres;
ALTER FUNCTION public.fail_bhrt_delivery_verification(uuid, text) OWNER TO postgres;
ALTER FUNCTION public.admin_confirm_bhrt_delivery(uuid, text) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.create_bhrt_purchase_order(text, numeric, text, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_bhrt_purchase_order(text, numeric, text, text, numeric) TO service_role;
REVOKE ALL ON FUNCTION public.create_bhrt_purchase_order_checkout(text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_bhrt_purchase_order_checkout(text, numeric) TO service_role;
REVOKE ALL ON FUNCTION public.submit_bhrt_payment(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_bhrt_payment(uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.get_bhrt_payment_verification_context(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_payment_verification_context(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.admin_get_presale_dashboard() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_presale_dashboard() TO authenticated;
REVOKE ALL ON FUNCTION public.admin_review_bhrt_payment(uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_review_bhrt_payment(uuid, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.admin_get_bhrt_delivery_context(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_bhrt_delivery_context(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.admin_record_bhrt_delivery(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_record_bhrt_delivery(uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.fail_bhrt_delivery_verification(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_confirm_bhrt_delivery(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_payment_verification(uuid, integer, numeric, integer, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION bhrt_private.verify_delivery_attestation_mac(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION bhrt_private.verify_payment_attestation_mac(text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_delivery_attestation(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_bhrt_delivery_attestation(text, uuid, text, uuid, text, bigint, text, text, text, text, integer, text, integer, text, bigint, bigint, text) TO service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_bhrt_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) TO service_role;

-- Public-facing application flows use the SECURITY DEFINER RPCs above. They
-- do not require direct table or sequence privileges for API roles.
REVOKE ALL ON TABLE public.admin_reviews, public.bhrt_allocations,
  public.crypto_payments, public.payment_network_config,
  public.purchase_orders, public.token_deliveries
  FROM PUBLIC, anon, authenticated, service_role;
DO $revoke_column_and_sequence_acl$
DECLARE
  v_column record;
  v_sequence record;
BEGIN
  -- Table-level REVOKE does not clear column ACLs. Remove any existing
  -- column-level grants from the same app roles without guessing column names.
  FOR v_column IN
    SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname = ANY (ARRAY[
        'admin_reviews', 'bhrt_allocations', 'crypto_payments',
        'payment_network_config', 'purchase_orders', 'token_deliveries'
      ])
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES (%I) ON TABLE %I.%I FROM PUBLIC, anon, authenticated, service_role',
      v_column.column_name, v_column.schema_name, v_column.table_name
    );
  END LOOP;

  -- Revoke only sequences owned by columns of these six workflow tables.
  FOR v_sequence IN
    SELECT seq_ns.nspname AS schema_name, seq.relname AS sequence_name
    FROM pg_catalog.pg_class seq
    JOIN pg_catalog.pg_namespace seq_ns ON seq_ns.oid = seq.relnamespace
    JOIN pg_catalog.pg_depend dep ON dep.objid = seq.oid
      AND dep.classid = 'pg_catalog.pg_class'::regclass
      AND dep.deptype IN ('a', 'i')
    JOIN pg_catalog.pg_class tbl ON tbl.oid = dep.refobjid
    JOIN pg_catalog.pg_namespace tbl_ns ON tbl_ns.oid = tbl.relnamespace
    WHERE seq.relkind = 'S' AND tbl_ns.nspname = 'public'
      AND tbl.relname = ANY (ARRAY[
        'admin_reviews', 'bhrt_allocations', 'crypto_payments',
        'payment_network_config', 'purchase_orders', 'token_deliveries'
      ])
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON SEQUENCE %I.%I FROM PUBLIC, anon, authenticated, service_role',
      v_sequence.schema_name, v_sequence.sequence_name
    );
  END LOOP;
END;
$revoke_column_and_sequence_acl$;
