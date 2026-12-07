-- A file the antivirus could not read (larger than it accepts, past its limits inside an
-- archive, or protected by a password) is blocked, like an infected one: with an antivirus
-- in place, nothing reaches people without a clear answer (D79). "not_scanned" stays only for
-- an installation that chose to run without one.

ALTER TABLE app.attachments DROP CONSTRAINT attachments_scan_result_check;
ALTER TABLE app.attachments ADD CONSTRAINT attachments_scan_result_check
  CHECK (scan_result IN ('clean', 'infected', 'unscannable', 'not_scanned'));

CREATE OR REPLACE FUNCTION app.record_scan_unguarded(p_id uuid, p_result text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_by uuid;
BEGIN
  IF p_result NOT IN ('clean', 'infected', 'unscannable', 'not_scanned') THEN
    RAISE EXCEPTION 'unknown scan result' USING ERRCODE = '22023';
  END IF;
  UPDATE app.attachments
  SET status = CASE WHEN p_result IN ('infected', 'unscannable') THEN 'blocked' ELSE 'ready' END
                 ::app.attachment_status,
      scan_result = p_result, scanned_at = now()
  WHERE id = p_id AND status = 'scanning'
  RETURNING created_by INTO v_by;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nothing to record' USING ERRCODE = 'CB003';
  END IF;
  IF p_result = 'infected' THEN
    PERFORM audit.record_as(v_by, NULL, 'attachment.blocked', 'attachment', p_id::text);
    PERFORM app.raise_alert('attachment_infected', 'critical', v_by,
                            jsonb_build_object('attachment_id', p_id));
  ELSIF p_result = 'unscannable' THEN
    PERFORM audit.record_as(v_by, NULL, 'attachment.unscannable', 'attachment', p_id::text);
    PERFORM app.raise_alert('attachment_unscannable', 'warning', v_by,
                            jsonb_build_object('attachment_id', p_id));
  END IF;
END
$$;
REVOKE EXECUTE ON FUNCTION app.record_scan_unguarded(uuid, text) FROM PUBLIC, cerebro_app;
