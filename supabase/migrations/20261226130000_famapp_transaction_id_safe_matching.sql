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
  v_candidate_count integer := 0;
BEGIN
  SELECT * INTO v_transaction FROM public.transactions WHERE tx_id = p_tx_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'transaction', to_jsonb(v_transaction),
      'matched_order_id', v_transaction.matched_order_id,
      'match_reason', v_transaction.match_reason,
      'idempotent', true
    );
  END IF;

  SELECT array_agg(DISTINCT reference) INTO v_references
  FROM (
    SELECT match_parts[1] AS reference
    FROM regexp_matches(upper(COALESCE(p_raw, '')), '(FAM_[A-F0-9]{8})', 'g') AS matches(match_parts)
  ) AS extracted;

  IF COALESCE(cardinality(v_references), 0) > 0 THEN
    IF cardinality(v_references) <> 1 OR p_order_reference IS DISTINCT FROM v_references[1] THEN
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
  ELSIF p_utr IS NOT NULL AND p_received_at IS NOT NULL THEN
    -- FamApp omits our FAM_ note. Match only with a unique UTR and exactly
    -- one unpaid order for the exact amount created within the 15-minute window.
    SELECT count(*) INTO v_candidate_count
    FROM public.orders
    WHERE amount = p_amount
      AND status IN ('PENDING', 'EXPIRED')
      AND transaction_id IS NULL
      AND created_at BETWEEN p_received_at - interval '15 minutes'
                         AND p_received_at + interval '1 minute';

    IF v_candidate_count = 1 THEN
      SELECT * INTO v_order
      FROM public.orders
      WHERE amount = p_amount
        AND status IN ('PENDING', 'EXPIRED')
        AND transaction_id IS NULL
        AND created_at BETWEEN p_received_at - interval '15 minutes'
                           AND p_received_at + interval '1 minute'
      FOR UPDATE;
      IF FOUND THEN
        v_matched_order_id := v_order.order_id;
        v_match_reason := 'unique_amount_time_match';
      ELSE
        v_match_reason := 'no_unique_recent_order';
      END IF;
    ELSIF v_candidate_count > 1 THEN
      v_match_reason := 'ambiguous_amount_time_match';
    ELSE
      v_match_reason := 'no_unique_recent_order';
    END IF;
  ELSE
    v_match_reason := 'missing_order_reference_and_transaction_id';
  END IF;

  IF p_utr IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(upper(p_utr), 0));
    IF EXISTS (SELECT 1 FROM public.transactions WHERE upper(utr) = upper(p_utr)) THEN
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
    p_amount, p_raw, p_received_at, v_matched_order_id,
    v_match_reason, p_sender, p_source
  )
  ON CONFLICT DO NOTHING
  RETURNING * INTO v_transaction;

  IF NOT FOUND THEN
    SELECT * INTO v_transaction FROM public.transactions WHERE tx_id = p_tx_id;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'transaction', to_jsonb(v_transaction),
        'matched_order_id', v_transaction.matched_order_id,
        'match_reason', v_transaction.match_reason,
        'idempotent', true
      );
    END IF;

    IF p_utr IS NOT NULL AND NOT v_duplicate_utr THEN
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
    SET status = 'PAID',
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
