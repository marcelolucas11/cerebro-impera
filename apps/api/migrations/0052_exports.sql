-- =============================================================================
-- Taking a list out as a spreadsheet (D90).
--
-- Exporting is a critical action: it needs the "export" capability, a recent
-- authenticator code, and — while the installation keeps the default — the
-- approval of an owner for anyone who is not one. An approval lets its person
-- take that one list out once, within the hour after it was given. Everything
-- is on the record, and owners hear of every request.
-- =============================================================================

ALTER TABLE app.instance_settings
  ADD COLUMN export_needs_approval boolean NOT NULL DEFAULT true;

CREATE TABLE app.export_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  list_id      uuid NOT NULL REFERENCES app.lists (id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES app.users (id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decision     text CHECK (decision IN ('approved', 'denied')),
  decided_by   uuid REFERENCES app.users (id),
  decided_at   timestamptz,
  used_at      timestamptz,
  CHECK ((decision IS NULL) = (decided_by IS NULL) AND (decision IS NULL) = (decided_at IS NULL)),
  CHECK (decided_by IS DISTINCT FROM requested_by),
  CHECK (used_at IS NULL OR decision = 'approved')
);
CREATE INDEX export_requests_pending_idx ON app.export_requests (requested_at DESC)
  WHERE decision IS NULL;
CREATE INDEX export_requests_mine_idx ON app.export_requests (requested_by, requested_at DESC);

-- Read by its person and by owners; written only through the functions below.
ALTER TABLE app.export_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY export_requests_select ON app.export_requests FOR SELECT TO cerebro_app
  USING (requested_by = authz.uid() OR authz.is_owner());
GRANT SELECT ON app.export_requests TO cerebro_app;

-- Whether this person may take this list out right now without asking anyone.
CREATE FUNCTION app.export_free(p_list uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT authz.is_owner()
      OR NOT (SELECT s.export_needs_approval FROM app.instance_settings s)
$$;

-- The checks every step shares: signed in, allowed to export, a recent code, and the list open.
CREATE FUNCTION app.export_checks(p_list uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF authz.uid() IS NULL OR NOT authz.has_capability('export') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  IF coalesce(authz.list_level(p_list), 'none') < 'view' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
END
$$;

CREATE FUNCTION app.request_export(p_list uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM app.export_checks(p_list);
  IF app.export_free(p_list) THEN
    RAISE EXCEPTION 'nothing to ask' USING ERRCODE = 'CB003';
  END IF;
  -- One open request per list, and never a flood of them.
  SELECT r.id INTO v_id FROM app.export_requests r
  WHERE r.requested_by = authz.uid() AND r.list_id = p_list AND r.decision IS NULL
    AND r.requested_at > now() - interval '1 day';
  IF FOUND THEN
    RETURN v_id;
  END IF;
  IF (SELECT count(*) FROM app.export_requests r
      WHERE r.requested_by = authz.uid() AND r.requested_at > now() - interval '1 day') >= 10 THEN
    RAISE EXCEPTION 'too many requests' USING ERRCODE = 'CB003';
  END IF;
  INSERT INTO app.export_requests (list_id, requested_by) VALUES (p_list, authz.uid())
  RETURNING id INTO v_id;
  PERFORM audit.record_as(authz.uid(), authz.client_ip(), 'export.requested', 'list',
                          p_list::text, jsonb_build_object('request_id', v_id));
  PERFORM app.raise_alert('export_requested', 'info', authz.uid(),
                          jsonb_build_object('list_id', p_list, 'request_id', v_id));
  RETURN v_id;
END
$$;

CREATE FUNCTION app.decide_export(p_id uuid, p_approve boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_list uuid;
BEGIN
  IF NOT authz.is_owner() OR p_approve IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  UPDATE app.export_requests
  SET decision = CASE WHEN p_approve THEN 'approved' ELSE 'denied' END,
      decided_by = authz.uid(), decided_at = now()
  WHERE id = p_id AND decision IS NULL AND requested_at > now() - interval '1 day'
    AND requested_by <> authz.uid()
  RETURNING list_id INTO v_list;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nothing to decide' USING ERRCODE = 'CB003';
  END IF;
  PERFORM audit.record_as(authz.uid(), authz.client_ip(),
                          CASE WHEN p_approve THEN 'export.approved' ELSE 'export.denied' END,
                          'list', v_list::text, jsonb_build_object('request_id', p_id));
END
$$;

-- Called right before the spreadsheet is put together. True when it may go: the person needs
-- no approval, or uses up an approval given in the last hour. Either way, it is on the record.
CREATE FUNCTION app.take_export(p_list uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_request uuid;
BEGIN
  PERFORM app.export_checks(p_list);
  IF NOT app.export_free(p_list) THEN
    UPDATE app.export_requests SET used_at = now()
    WHERE id = (
      SELECT r.id FROM app.export_requests r
      WHERE r.requested_by = authz.uid() AND r.list_id = p_list AND r.decision = 'approved'
        AND r.used_at IS NULL AND r.decided_at > now() - interval '1 hour'
      ORDER BY r.decided_at DESC LIMIT 1
      FOR UPDATE
    )
    RETURNING id INTO v_request;
    IF v_request IS NULL THEN
      RETURN false;
    END IF;
  END IF;
  PERFORM audit.record_as(authz.uid(), authz.client_ip(), 'export.downloaded', 'list',
                          p_list::text,
                          CASE WHEN v_request IS NULL THEN '{}'::jsonb
                               ELSE jsonb_build_object('request_id', v_request) END);
  RETURN true;
END
$$;

-- Only owners change whether exports need an approval; turning it off is on the record.
CREATE FUNCTION app.set_export_needs_approval(p_value boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT authz.is_owner() OR p_value IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  UPDATE app.instance_settings SET export_needs_approval = p_value;
  PERFORM audit.record_as(authz.uid(), authz.client_ip(), 'instance_settings.update', NULL, NULL,
                          jsonb_build_object('export_needs_approval', p_value));
  IF NOT p_value THEN
    PERFORM app.raise_alert('export_approval_off', 'warning', authz.uid());
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION
  app.request_export(uuid),
  app.decide_export(uuid, boolean),
  app.take_export(uuid),
  app.export_free(uuid),
  app.set_export_needs_approval(boolean)
TO cerebro_app;
