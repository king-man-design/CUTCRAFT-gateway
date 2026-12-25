ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS base_amount numeric(12, 2),
  ADD COLUMN IF NOT EXISTS device_id text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

UPDATE public.orders
SET
  base_amount = COALESCE(base_amount, amount),
  expires_at = COALESCE(expires_at, created_at + interval '10 minutes');

ALTER TABLE public.orders
  ALTER COLUMN base_amount SET NOT NULL,
  ALTER COLUMN expires_at SET NOT NULL;

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS sender text,
  ADD COLUMN IF NOT EXISTS source text;

CREATE OR REPLACE FUNCTION public.process_payment_notification(
  p_tx_id text,
  p_utr text,
  p_amount numeric,
  p_raw text,
  p_received_at timestamptz,
  p_order_reference text,
  p_sender text,
  p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_transaction public.transactions%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_references text[];
  v_matched_order_id text;
  v_match_reason text;
  v_duplicate_utr boolean := false;
BEGIN
  SELECT * INTO v_transaction
  FROM public.transactions
  WHERE tx_id = p_tx_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'transaction', to_jsonb(v_transaction),
      'matched_order_id', v_transaction.matched_order_id,
      'match_reason', v_transaction.match_reason,
      'idempotent', true
    );
  END IF;

  SELECT array_agg(DISTINCT reference)
  INTO v_references
  FROM (
    SELECT match_parts[1] AS reference
    FROM regexp_matches(upper(COALESCE(p_raw, '')), '(FAM_[A-F0-9]{8})', 'g') AS matches(match_parts)
  ) AS extracted;

  IF COALESCE(cardinality(v_references), 0) = 0 THEN
    v_match_reason := 'missing_order_reference';
  ELSIF cardinality(v_references) <> 1 OR p_order_reference IS DISTINCT FROM v_references[1] THEN
    v_match_reason := 'order_reference_mismatch';
  ELSE
    SELECT * INTO v_order
    FROM public.orders
    WHERE order_id = p_order_reference
      AND amount = p_amount
      AND status IN ('PENDING', 'EXPIRED')
    FOR UPDATE;

    IF FOUND THEN
      v_matched_order_id := v_order.order_id;
    ELSE
      v_match_reason := 'order_reference_mismatch';
    END IF;
  END IF;

  IF p_utr IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(upper(p_utr), 0));

    IF EXISTS (
      SELECT 1 FROM public.transactions WHERE upper(utr) = upper(p_utr)
    ) THEN
      v_duplicate_utr := true;
      v_matched_order_id := NULL;
      v_match_reason := 'duplicate_transaction';
    END IF;
  END IF;

  INSERT INTO public.transactions (
    tx_id, utr, amount, raw, received_at, matched_order_id,
    match_reason, sender, source
  )
  VALUES (
    p_tx_id,
    CASE WHEN v_duplicate_utr THEN NULL ELSE p_utr END,
    p_amount,
    p_raw,
    p_received_at,
    v_matched_order_id,
    v_match_reason,
    p_sender,
    p_source
  )
  ON CONFLICT DO NOTHING
  RETURNING * INTO v_transaction;

  IF NOT FOUND THEN
    SELECT * INTO v_transaction
    FROM public.transactions
    WHERE tx_id = p_tx_id;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'transaction', to_jsonb(v_transaction),
        'matched_order_id', v_transaction.matched_order_id,
        'match_reason', v_transaction.match_reason,
        'idempotent', true
      );
    END IF;

    IF p_utr IS NOT NULL AND NOT v_duplicate_utr THEN
      v_duplicate_utr := true;
      v_matched_order_id := NULL;
      v_match_reason := 'duplicate_transaction';

      INSERT INTO public.transactions (
        tx_id, utr, amount, raw, received_at, matched_order_id,
        match_reason, sender, source
      )
      VALUES (
        p_tx_id, NULL, p_amount, p_raw, p_received_at, NULL,
        v_match_reason, p_sender, p_source
      )
      RETURNING * INTO v_transaction;
    ELSE
      RAISE EXCEPTION 'Unable to persist transaction %', p_tx_id;
    END IF;
  END IF;

  IF v_matched_order_id IS NOT NULL THEN
    UPDATE public.orders
    SET
      status = 'PAID',
      paid_at = p_received_at,
      transaction_id = p_tx_id,
      late_payment = (v_order.status = 'EXPIRED')
    WHERE order_id = v_matched_order_id
      AND status IN ('PENDING', 'EXPIRED');
  END IF;

  RETURN jsonb_build_object(
    'transaction', to_jsonb(v_transaction),
    'matched_order_id', v_matched_order_id,
    'match_reason', v_match_reason,
    'idempotent', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_payment_notification(
  text, text, numeric, text, timestamptz, text, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.process_payment_notification(
  text, text, numeric, text, timestamptz, text, text, text
) TO service_role;
