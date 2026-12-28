BEGIN;

-- 1. Separate the BHRT destination and payment sender.
ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS bhrt_receiving_wallet text,
  ADD COLUMN IF NOT EXISTS payment_sender_wallet text;

ALTER TABLE public.crypto_payments
  ADD COLUMN IF NOT EXISTS payment_sender_wallet text;

-- Rates are operator-controlled database configuration. Ignore any rate
-- supplied by a checkout client.
ALTER TABLE public.payment_network_config
  ADD COLUMN IF NOT EXISTS usdt_per_asset numeric;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payment_network_config_usdt_per_asset_positive'
      AND conrelid = 'public.payment_network_config'::regclass
  ) THEN
    ALTER TABLE public.payment_network_config
      ADD CONSTRAINT payment_network_config_usdt_per_asset_positive
      CHECK (usdt_per_asset IS NULL OR usdt_per_asset > 0);
  END IF;
END;
$$;

UPDATE public.payment_network_config
SET usdt_per_asset = 1
WHERE asset = 'USDT';

-- Preserve the original BSC receiving wallet.
UPDATE public.purchase_orders
SET bhrt_receiving_wallet = buyer_wallet
WHERE bhrt_receiving_wallet IS NULL
  AND payment_network = 'BSC';

-- 2. Create a multichain order.
CREATE OR REPLACE FUNCTION public.create_bhrt_multichain_order_checkout(
  p_bhrt_receiving_wallet text,
  p_payment_sender_wallet text,
  p_bhrt_quantity numeric,
  p_network text,
  p_asset text,
  p_asset_to_usdt_rate numeric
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
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF p_bhrt_receiving_wallet IS NULL
     OR p_bhrt_receiving_wallet !~* '^0x[a-f0-9]{40}$' THEN
    RAISE EXCEPTION 'Invalid BHRT receiving wallet';
  END IF;

  IF p_payment_sender_wallet IS NULL OR length(trim(p_payment_sender_wallet)) = 0 THEN
    RAISE EXCEPTION 'Payment sender wallet required';
  END IF;

  IF p_bhrt_quantity IS NULL
     OR p_bhrt_quantity <= 0
     OR p_bhrt_quantity > 400000000
     OR scale(p_bhrt_quantity) > 18 THEN
    RAISE EXCEPTION 'Invalid BHRT quantity';
  END IF;

  IF p_network NOT IN ('BSC', 'TRON', 'BITCOIN', 'ETHEREUM') THEN
    RAISE EXCEPTION 'Unsupported network';
  END IF;

  IF NOT (
    (p_network = 'BSC' AND p_asset IN ('USDT', 'BNB'))
    OR (p_network = 'TRON' AND p_asset IN ('USDT', 'TRX'))
    OR (p_network = 'BITCOIN' AND p_asset = 'BTC')
    OR (p_network = 'ETHEREUM' AND p_asset = 'ETH')
  ) THEN
    RAISE EXCEPTION 'Unsupported network and asset combination';
  END IF;

  -- Validate payment sender address format.
  IF p_network IN ('BSC', 'ETHEREUM')
     AND p_payment_sender_wallet !~* '^0x[a-f0-9]{40}$' THEN
    RAISE EXCEPTION 'Invalid EVM sender wallet';
  ELSIF p_network = 'TRON'
     AND p_payment_sender_wallet !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
    RAISE EXCEPTION 'Invalid TRON sender wallet';
  ELSIF p_network = 'BITCOIN'
     AND p_payment_sender_wallet !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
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
     OR v_config.decimals IS NULL
     OR v_config.usdt_per_asset IS NULL THEN
    RAISE EXCEPTION 'Payment method unavailable';
  END IF;

  IF v_config.decimals < 0 OR v_config.decimals > 18 THEN
    RAISE EXCEPTION 'Invalid payment precision';
  END IF;

  -- Preserve existing BHRT pricing and bonus rules.
  v_subtotal := (p_bhrt_quantity / 1000) * 0.27778;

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

  -- Retain p_asset_to_usdt_rate for draft-RPC compatibility only. It is
  -- deliberately ignored; the configured database rate is authoritative.
  v_payment_amount := v_subtotal / v_config.usdt_per_asset;
  v_payment_raw := round(
    v_payment_amount * power(10::numeric, v_config.decimals)
  );

  IF v_payment_raw <= 0 THEN
    RAISE EXCEPTION 'Payment amount below minimum raw unit';
  END IF;

  v_payment_amount :=
    v_payment_raw / power(10::numeric, v_config.decimals);

  -- Serialize allocation reservations.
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
    receiving_address_snapshot,
    quote_expires_at
  )
  VALUES (
    trim(p_bhrt_receiving_wallet),
    trim(p_bhrt_receiving_wallet),
    trim(p_payment_sender_wallet),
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
    v_config.usdt_per_asset,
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
      'bhrt_quantity', v_order.total_bhrt,
      'bonus_percent', v_order.bonus_percent,
      'expected_payment_amount', v_order.expected_payment_amount,
      'expected_payment_amount_raw', v_order.expected_payment_amount_raw::text,
      'receiving_address', v_order.receiving_address_snapshot,
      'quote_expires_at', v_order.quote_expires_at,
      'payment_network', v_order.payment_network,
      'payment_asset', v_order.payment_asset,
      'asset_to_usdt_rate', v_order.asset_to_usdt_rate,
      'payment_sender_wallet', trim(p_payment_sender_wallet),
      'bhrt_receiving_wallet', trim(p_bhrt_receiving_wallet)
    )
  );
END;
$function$;

-- 3. Submit a transaction for the selected method.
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
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF p_tx_hash IS NULL OR p_payment_sender_wallet IS NULL THEN
    RAISE EXCEPTION 'Transaction hash and sender wallet required';
  END IF;

  IF p_network IN ('BSC', 'ETHEREUM') THEN
    IF p_tx_hash !~* '^0x[a-f0-9]{64}$'
       OR p_payment_sender_wallet !~* '^0x[a-f0-9]{40}$' THEN
      RAISE EXCEPTION 'Invalid EVM transaction or sender';
    END IF;
  ELSIF p_network IN ('TRON', 'BITCOIN') THEN
    IF p_tx_hash !~* '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'Invalid transaction hash';
    END IF;

    IF p_network = 'TRON'
       AND p_payment_sender_wallet !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'Invalid TRON sender';
    END IF;

    IF p_network = 'BITCOIN'
       AND p_payment_sender_wallet !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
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

  SELECT *
  INTO v_order
  FROM public.purchase_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found';
  END IF;

  IF v_order.status <> 'pending_payment' THEN
    RAISE EXCEPTION 'Order is not awaiting payment';
  END IF;

  IF v_order.quote_expires_at <= now() THEN
    RAISE EXCEPTION 'Order has expired';
  END IF;

  IF v_order.payment_network <> p_network
     OR v_order.payment_asset <> p_asset THEN
    RAISE EXCEPTION 'Payment method does not match order';
  END IF;

  IF lower(v_order.payment_sender_wallet) <> lower(trim(p_payment_sender_wallet)) THEN
    RAISE EXCEPTION 'Payment sender wallet does not match order';
  END IF;

  SELECT *
  INTO v_config
  FROM public.payment_network_config
  WHERE network = p_network
    AND asset = p_asset
    AND enabled = true
  FOR SHARE;

  IF NOT FOUND
     OR v_config.receiving_address IS DISTINCT FROM v_order.receiving_address_snapshot THEN
    RAISE EXCEPTION 'Payment method unavailable or receiving address changed';
  END IF;

  INSERT INTO public.crypto_payments (
    order_id,
    buyer_wallet,
    payment_sender_wallet,
    network,
    asset,
    tx_hash,
    transfer_index,
    received_amount_raw,
    expected_amount_raw,
    receiving_address,
    confirmations,
    status,
    verification_note
  )
  VALUES (
    v_order.id,
    COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet),
    trim(p_payment_sender_wallet),
    p_network,
    p_asset,
    CASE
      WHEN p_network IN ('BSC', 'ETHEREUM')
      THEN lower(p_tx_hash)
      ELSE lower(p_tx_hash)
    END,
    0,
    0,
    v_order.expected_payment_amount_raw,
    v_order.receiving_address_snapshot,
    0,
    'pending_verification',
    'Submitted; independent network verification pending'
  )
  RETURNING id INTO v_payment_id;

  UPDATE public.purchase_orders
  SET status = 'payment_submitted',
      updated_at = now()
  WHERE id = v_order.id;

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'order_id', v_order.id,
    'status', 'pending_verification'
  );
END;
$function$;

-- Restrict RPC access to service role.
REVOKE ALL ON FUNCTION public.create_bhrt_multichain_order_checkout(
  text, text, numeric, text, text, numeric
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_bhrt_multichain_order_checkout(
  text, text, numeric, text, text, numeric
) TO service_role;

REVOKE ALL ON FUNCTION public.submit_bhrt_multichain_payment(
  uuid, text, text, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.submit_bhrt_multichain_payment(
  uuid, text, text, text, text
) TO service_role;

COMMIT;
