BEGIN;

-- The checkout migration is intentionally still gated by payment_network_config.enabled.
ALTER TABLE public.crypto_payments
  DROP CONSTRAINT IF EXISTS crypto_payments_status_check;
ALTER TABLE public.crypto_payments
  ADD CONSTRAINT crypto_payments_status_check CHECK (status = ANY (ARRAY[
    'pending_verification', 'verified', 'rejected', 'underpaid', 'overpaid',
    'approved', 'delivery_pending', 'delivered'
  ]));

-- A transaction can belong to only one payment order on a given network.
CREATE UNIQUE INDEX IF NOT EXISTS crypto_payments_network_tx_hash_unique
  ON public.crypto_payments (network, lower(tx_hash));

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
  SELECT * INTO v_payment FROM public.crypto_payments
  WHERE id = p_payment_id AND status IN ('pending_verification', 'verified', 'underpaid', 'overpaid', 'rejected');
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment is not available for verification'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id;
  IF NOT FOUND OR v_order.status <> 'payment_submitted' THEN RAISE EXCEPTION 'Order is not pending verification'; END IF;
  SELECT * INTO v_config FROM public.payment_network_config
  WHERE network = v_payment.network AND asset = v_payment.asset AND enabled = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment method is disabled or unavailable'; END IF;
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
     OR lower(p_token_contract) <> lower(v_expected_contract)
     OR lower(p_sender) <> lower(v_sender)
     OR lower(p_recipient) <> lower(v_payment.receiving_address)
     OR lower(v_payment.receiving_address) <> lower(v_order.receiving_address_snapshot)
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
  IF NOT bhrt_private.verify_payment_attestation_mac(p_key_id, v_message, p_signature) THEN RAISE EXCEPTION 'Invalid payment attestation'; END IF;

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

CREATE OR REPLACE FUNCTION public.admin_review_bhrt_multichain_payment(
  p_payment_id uuid, p_decision text, p_note text DEFAULT NULL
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
  v_receiving_wallet text;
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
    IF v_payment.status <> 'verified' OR v_order.status <> 'verified'
       OR v_payment.received_amount_raw <> v_payment.expected_amount_raw
       OR v_payment.expected_amount_raw <> v_order.expected_payment_amount_raw THEN
      RAISE EXCEPTION 'Only exact independently verified payments can be approved';
    END IF;
    v_receiving_wallet := COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet);
    v_bhrt_raw := v_order.total_bhrt * 1000000000000000000;
    IF v_bhrt_raw <> trunc(v_bhrt_raw) OR v_order.total_bhrt > 400000000 THEN
      RAISE EXCEPTION 'Bonus-inclusive BHRT allocation is invalid';
    END IF;
    SELECT COALESCE((
      SELECT sum(po.total_bhrt::numeric) FROM public.purchase_orders po
      WHERE po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
         OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now()))
    ), 0) + COALESCE((
      SELECT sum(a.bhrt_amount_raw::numeric / 1000000000000000000::numeric)
      FROM public.bhrt_allocations a
      WHERE a.order_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.purchase_orders po WHERE po.id = a.order_id
          AND (po.status IN ('payment_submitted', 'underpaid', 'overpaid', 'verified', 'approved', 'delivery_pending', 'delivered')
            OR (po.status = 'pending_payment' AND (po.quote_expires_at IS NULL OR po.quote_expires_at > now())))
      )
    ), 0) INTO v_reserved_bhrt;
    IF v_reserved_bhrt > 400000000 THEN RAISE EXCEPTION 'Existing reservations exceed the presale cap'; END IF;
    INSERT INTO public.bhrt_allocations(payment_id, order_id, buyer_wallet, bhrt_amount_raw)
    VALUES (v_payment.id, v_order.id, v_receiving_wallet, v_bhrt_raw) RETURNING id INTO v_allocation_id;
    INSERT INTO public.token_deliveries(allocation_id, network, destination_wallet, status)
    VALUES (v_allocation_id, 'BSC', v_receiving_wallet, 'pending');
    UPDATE public.crypto_payments SET status = 'delivery_pending', updated_at = now() WHERE id = v_payment.id;
    UPDATE public.purchase_orders SET status = 'delivery_pending', updated_at = now() WHERE id = v_order.id;
  ELSE
    IF v_payment.status IN ('rejected', 'approved', 'delivery_pending', 'delivered')
       OR v_order.status IN ('rejected', 'delivery_pending', 'delivered') THEN RAISE EXCEPTION 'Payment can no longer be rejected'; END IF;
    UPDATE public.crypto_payments SET status = 'rejected', verification_note = COALESCE(v_note, verification_note), updated_at = now() WHERE id = v_payment.id;
    UPDATE public.purchase_orders SET status = 'rejected', updated_at = now() WHERE id = v_order.id;
  END IF;
  INSERT INTO public.admin_reviews(payment_id, decision, admin_id, note) VALUES (v_payment.id, p_decision, auth.uid(), v_note);
  RETURN jsonb_build_object('success', true, 'decision', p_decision, 'allocation_id', v_allocation_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_bhrt_public_payment_methods()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'network', network, 'asset', asset, 'receiving_address', receiving_address,
    'token_contract', token_contract, 'decimals', decimals,
    'min_confirmations', min_confirmations, 'enabled', enabled
  ) ORDER BY network, asset), '[]'::jsonb)
  FROM public.payment_network_config
$function$;

CREATE OR REPLACE FUNCTION public.get_bhrt_order_status(p_order_id uuid, p_bhrt_receiving_wallet text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_order public.purchase_orders%ROWTYPE;
  v_payments jsonb;
  v_deliveries jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required'; END IF;
  SELECT * INTO v_order FROM public.purchase_orders
  WHERE id = p_order_id AND lower(COALESCE(bhrt_receiving_wallet, buyer_wallet)) = lower(p_bhrt_receiving_wallet);
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'payment_id', cp.id, 'network', cp.network, 'asset', cp.asset, 'tx_hash', cp.tx_hash,
    'status', cp.status, 'confirmations', cp.confirmations,
    'received_amount_raw', cp.received_amount_raw::text,
    'expected_amount_raw', cp.expected_amount_raw::text,
    'verification_note', cp.verification_note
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
    'order', jsonb_build_object('id', v_order.id, 'status', v_order.status,
      'network', v_order.payment_network, 'asset', v_order.payment_asset,
      'bhrt_receiving_wallet', COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet),
      'base_bhrt', v_order.bhrt_quantity::text, 'bonus_bhrt', v_order.bonus_bhrt::text,
      'total_bhrt', v_order.total_bhrt::text, 'expected_amount', v_order.expected_payment_amount::text,
      'quote_expires_at', v_order.quote_expires_at),
    'payments', v_payments, 'deliveries', v_deliveries
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_bhrt_multichain_payment_verification_context(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_multichain_payment_verification_context(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.finalize_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, text, integer, integer, text, integer, text, bigint, bigint, text) TO service_role;
REVOKE ALL ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.get_bhrt_public_payment_methods() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_public_payment_methods() TO service_role;
REVOKE ALL ON FUNCTION public.get_bhrt_order_status(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_bhrt_order_status(uuid, text) TO service_role;

COMMIT;
