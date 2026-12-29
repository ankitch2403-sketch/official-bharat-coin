BEGIN;

-- BHRT Launch Hardening Migration (additive, idempotent)
-- Does NOT enable any payment method and does NOT alter historical data.
-- Addresses findings from the 2026-12-28 pre-launch audit:
--   1. Aligns EXECUTE grant on admin_get_bhrt_delivery_context(uuid) to authenticated
--      (production snapshot showed it granted to service_role while the function body
--      requires auth.role() = 'authenticated' and auth.uid() = ADMIN_UID).
--   2. Hardens admin_review_bhrt_multichain_payment against mismatched payment/order
--      network/asset, non-positive amounts, missing confirmations, and race updates.
--   3. Hardens reject_bhrt_multichain_payment_attestation with per-network format
--      validation and NOT FOUND checks after status updates.

-- 1. Ensure admin_get_bhrt_delivery_context matches verify-delivery JWT forwarding
--    and serializes allocation.bhrt_amount_raw (numeric(78,0)) as a JSON string so
--    JavaScript JSON.parse never loses precision or turns it into scientific notation.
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
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN
    RAISE EXCEPTION 'Admin access denied';
  END IF;
  SELECT * INTO v_delivery FROM public.token_deliveries WHERE id = p_delivery_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery not found';
  END IF;
  SELECT * INTO v_allocation FROM public.bhrt_allocations WHERE id = v_delivery.allocation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Allocation not found';
  END IF;
  RETURN jsonb_build_object(
    'delivery', to_jsonb(v_delivery),
    'allocation', jsonb_set(
      to_jsonb(v_allocation),
      '{bhrt_amount_raw}',
      COALESCE(to_jsonb(v_allocation.bhrt_amount_raw::text), 'null'::jsonb)
    )
  );
END;
$function$;
ALTER FUNCTION public.admin_get_bhrt_delivery_context(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_get_bhrt_delivery_context(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_bhrt_delivery_context(uuid) TO authenticated;

-- 1b. Harden admin_record_bhrt_delivery against NULL tx_hash and non-BSC deliveries.
CREATE OR REPLACE FUNCTION public.admin_record_bhrt_delivery(p_delivery_id uuid, p_tx_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_delivery public.token_deliveries%ROWTYPE;
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN
    RAISE EXCEPTION 'Admin access denied';
  END IF;
  IF p_tx_hash IS NULL OR p_tx_hash !~* '^0x[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid transaction hash';
  END IF;
  UPDATE public.token_deliveries SET tx_hash = lower(p_tx_hash), status = 'submitted'
  WHERE id = p_delivery_id AND network = 'BSC' AND status IN ('pending', 'failed')
  RETURNING * INTO v_delivery;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery is not available for submission';
  END IF;
  RETURN jsonb_build_object('success', true, 'delivery_id', v_delivery.id, 'status', v_delivery.status);
END;
$function$;
ALTER FUNCTION public.admin_record_bhrt_delivery(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_record_bhrt_delivery(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_record_bhrt_delivery(uuid, text) TO authenticated;

-- 2. Harden admin_review_bhrt_multichain_payment.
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
  v_config public.payment_network_config%ROWTYPE;
  v_allocation_id uuid;
  v_bhrt_raw numeric;
  v_reserved_bhrt numeric;
  v_note text := NULLIF(trim(COALESCE(p_note, '')), '');
  v_receiving_wallet text;
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS DISTINCT FROM 'c2f71401-e795-4a07-945e-61555b8b8ae3'::uuid THEN
    RAISE EXCEPTION 'Admin access denied';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Invalid review decision';
  END IF;
  IF length(COALESCE(p_note, '')) > 500 THEN
    RAISE EXCEPTION 'Review note is too long';
  END IF;
  IF p_decision = 'rejected' AND v_note IS NULL THEN
    RAISE EXCEPTION 'A rejection note is required';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(42100, 400000000);

  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.order_id IS NULL THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found';
  END IF;

  IF p_decision = 'approved' THEN
    IF v_payment.network IS DISTINCT FROM v_order.payment_network
       OR v_payment.asset IS DISTINCT FROM v_order.payment_asset THEN
      RAISE EXCEPTION 'Payment method does not match order';
    END IF;
    IF v_payment.status <> 'verified' OR v_order.status <> 'verified'
       OR v_payment.received_amount_raw IS NULL
       OR v_payment.received_amount_raw <= 0
       OR v_payment.received_amount_raw <> v_payment.expected_amount_raw
       OR v_payment.expected_amount_raw <> v_order.expected_payment_amount_raw
       OR v_payment.transfer_index < 0 THEN
      RAISE EXCEPTION 'Only exact independently verified payments can be approved';
    END IF;
    SELECT * INTO v_config FROM public.payment_network_config
    WHERE network = v_payment.network AND asset = v_payment.asset FOR SHARE;
    IF NOT FOUND OR v_config.enabled IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Payment method is disabled or unavailable';
    END IF;
    IF v_config.min_confirmations IS NULL OR v_config.min_confirmations < 1
       OR COALESCE(v_payment.confirmations, 0) < v_config.min_confirmations THEN
      RAISE EXCEPTION 'Payment confirmations do not meet network requirement';
    END IF;
    v_receiving_wallet := COALESCE(v_order.bhrt_receiving_wallet, v_order.buyer_wallet);
    IF v_receiving_wallet IS NULL OR v_receiving_wallet !~* '^0x[a-f0-9]{40}$'
       OR lower(v_payment.buyer_wallet) IS DISTINCT FROM lower(v_receiving_wallet) THEN
      RAISE EXCEPTION 'Invalid BHRT receiving wallet';
    END IF;
    IF NOT bhrt_private.addresses_match(v_payment.network, v_payment.receiving_address, v_order.receiving_address_snapshot)
       OR NOT bhrt_private.addresses_match(v_payment.network, v_payment.receiving_address, v_config.receiving_address)
       OR NOT bhrt_private.addresses_match(
         v_payment.network,
         COALESCE(v_payment.payment_sender_wallet, v_payment.buyer_wallet),
         COALESCE(v_order.payment_sender_wallet, v_order.buyer_wallet)
       ) THEN
      RAISE EXCEPTION 'Payment addresses do not match order or network configuration';
    END IF;
    IF v_order.total_bhrt IS NULL OR v_order.total_bhrt <= 0 OR v_order.total_bhrt > 400000000 THEN
      RAISE EXCEPTION 'Bonus-inclusive BHRT allocation is invalid';
    END IF;
    v_bhrt_raw := v_order.total_bhrt * 1000000000000000000;
    IF v_bhrt_raw <= 0 OR v_bhrt_raw <> pg_catalog.trunc(v_bhrt_raw) THEN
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
    IF v_reserved_bhrt > 400000000 THEN
      RAISE EXCEPTION 'Existing reservations exceed the presale cap';
    END IF;

    INSERT INTO public.bhrt_allocations(payment_id, order_id, buyer_wallet, bhrt_amount_raw)
    VALUES (v_payment.id, v_order.id, v_receiving_wallet, v_bhrt_raw)
    RETURNING id INTO v_allocation_id;
    INSERT INTO public.token_deliveries(allocation_id, network, destination_wallet, status)
    VALUES (v_allocation_id, 'BSC', v_receiving_wallet, 'pending');
    UPDATE public.crypto_payments SET status = 'delivery_pending', updated_at = now()
      WHERE id = v_payment.id AND status = 'verified';
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
    UPDATE public.purchase_orders SET status = 'delivery_pending', updated_at = now()
      WHERE id = v_order.id AND status = 'verified';
    IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
  ELSE
    IF v_payment.status IN ('rejected', 'approved', 'delivery_pending', 'delivered')
       OR v_order.status IN ('rejected', 'approved', 'delivery_pending', 'delivered')
       OR EXISTS (SELECT 1 FROM public.bhrt_allocations a WHERE a.payment_id = v_payment.id OR a.order_id = v_order.id) THEN
      RAISE EXCEPTION 'Payment can no longer be rejected';
    END IF;
    UPDATE public.crypto_payments SET status = 'rejected', verification_note = COALESCE(v_note, verification_note), updated_at = now()
      WHERE id = v_payment.id AND status NOT IN ('rejected', 'approved', 'delivery_pending', 'delivered');
    IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
    UPDATE public.purchase_orders SET status = 'rejected', updated_at = now()
      WHERE id = v_order.id AND status NOT IN ('rejected', 'approved', 'delivery_pending', 'delivered');
    IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
  END IF;

  INSERT INTO public.admin_reviews(payment_id, decision, admin_id, note)
  VALUES (v_payment.id, p_decision, auth.uid(), v_note);
  RETURN jsonb_build_object('success', true, 'decision', p_decision, 'allocation_id', v_allocation_id);
END;
$function$;
ALTER FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_review_bhrt_multichain_payment(uuid, text, text) TO authenticated;

-- 3. Harden reject_bhrt_multichain_payment_attestation with finality, consistency,
--    per-network format validation, and NOT FOUND guards.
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
     OR p_confirmations < 1
     OR p_block_hash !~* '^(0x)?[0-9a-f]{64}$'
     OR p_issued_at > v_now + 30 OR p_expires_at <= v_now
     OR p_expires_at <= p_issued_at OR p_expires_at - p_issued_at > 300 THEN
    RAISE EXCEPTION 'Rejection attestation evidence is invalid or expired';
  END IF;
  IF (p_reason_code = 'transaction_failed' AND p_receipt_status <> 0)
     OR (p_reason_code <> 'transaction_failed' AND p_receipt_status <> 1) THEN
    RAISE EXCEPTION 'Rejection reason does not match receipt status';
  END IF;

  SELECT * INTO v_payment FROM public.crypto_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.status <> 'pending_verification'
     OR lower(v_payment.tx_hash) IS DISTINCT FROM lower(p_tx_hash) THEN
    RAISE EXCEPTION 'Payment changed before rejection finalization';
  END IF;
  SELECT * INTO v_order FROM public.purchase_orders WHERE id = v_payment.order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status <> 'payment_submitted'
     OR v_order.payment_network IS DISTINCT FROM v_payment.network
     OR v_order.payment_asset IS DISTINCT FROM v_payment.asset THEN
    RAISE EXCEPTION 'Order changed before rejection finalization';
  END IF;
  SELECT * INTO STRICT v_config FROM public.payment_network_config
  WHERE network = v_payment.network AND asset = v_payment.asset AND enabled = true;
  IF v_config.min_confirmations IS NULL OR v_config.min_confirmations < 1
     OR p_confirmations < v_config.min_confirmations THEN
    RAISE EXCEPTION 'Rejection confirmations do not meet network finality requirement';
  END IF;
  v_expected_chain := CASE v_payment.network
    WHEN 'BSC' THEN 56 WHEN 'ETHEREUM' THEN 1 WHEN 'TRON' THEN 728126428 WHEN 'BITCOIN' THEN 0 ELSE -1 END;
  IF p_chain_id <> v_expected_chain THEN
    RAISE EXCEPTION 'Rejection chain ID does not match payment network';
  END IF;
  IF v_payment.network IN ('BSC', 'ETHEREUM') THEN
    IF p_tx_hash !~* '^0x[0-9a-f]{64}$' OR p_block_hash !~* '^0x[0-9a-f]{64}$'
       OR p_sender !~* '^0x[0-9a-f]{40}$' OR p_recipient !~* '^0x[0-9a-f]{40}$' THEN
      RAISE EXCEPTION 'Invalid EVM rejection evidence';
    END IF;
  ELSIF v_payment.network = 'TRON' THEN
    IF p_tx_hash !~* '^[0-9a-f]{64}$' OR p_block_hash !~* '^[0-9a-f]{64}$'
       OR p_sender !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' OR p_recipient !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'Invalid TRON rejection evidence';
    END IF;
  ELSIF v_payment.network = 'BITCOIN' THEN
    IF p_tx_hash !~* '^[0-9a-f]{64}$' OR p_block_hash !~* '^[0-9a-f]{64}$'
       OR p_sender !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$'
       OR p_recipient !~ '^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$' THEN
      RAISE EXCEPTION 'Invalid Bitcoin rejection evidence';
    END IF;
  END IF;
  IF (p_reason_code = 'transaction_failed' AND v_payment.network = 'BITCOIN')
     OR (p_reason_code IN ('ambiguous_matching_outputs', 'invalid_output_amount') AND v_payment.network <> 'BITCOIN')
     OR (p_reason_code IN ('wrong_asset_contract', 'transaction_contract_missing') AND v_payment.network <> 'TRON')
     OR (p_reason_code = 'invalid_native_amount' AND v_config.token_contract IS NOT NULL)
     OR (p_reason_code IN ('wrong_token_contract', 'matching_transfer_not_found', 'ambiguous_matching_transfers') AND v_config.token_contract IS NULL) THEN
    RAISE EXCEPTION 'Rejection reason is not valid for this payment method';
  END IF;
  IF NOT bhrt_private.addresses_match(v_payment.network, p_sender, COALESCE(v_payment.payment_sender_wallet, v_payment.buyer_wallet))
     OR NOT bhrt_private.addresses_match(v_payment.network, p_recipient, v_payment.receiving_address)
     OR NOT bhrt_private.addresses_match(v_payment.network, v_payment.receiving_address, v_order.receiving_address_snapshot)
     OR NOT bhrt_private.addresses_match(v_payment.network, v_payment.receiving_address, v_config.receiving_address)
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
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment status changed'; END IF;
  UPDATE public.purchase_orders SET status = 'rejected', updated_at = pg_catalog.now()
  WHERE id = v_order.id AND status = 'payment_submitted';
  IF NOT FOUND THEN RAISE EXCEPTION 'Order status changed'; END IF;
  RETURN pg_catalog.jsonb_build_object('success', true, 'payment_id', v_payment.id, 'order_id', v_order.id,
    'status', 'rejected', 'reason', p_reason_code);
END;
$function$;
ALTER FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_bhrt_multichain_payment_attestation(text, uuid, uuid, text, bigint, text, text, text, integer, text, integer, text, bigint, bigint, text) TO service_role;

COMMIT;
