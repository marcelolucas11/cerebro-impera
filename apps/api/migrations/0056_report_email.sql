-- =============================================================================
-- The weekly report by e-mail (D60/D95).
--
-- Owners set the company's mail server and who else gets the report (a manager
-- outside the app, for example). The password is sealed by the API before it
-- gets here; nobody reads it back. The routine sends each week's report once.
-- =============================================================================

CREATE TABLE app.mail_settings (
  id               boolean PRIMARY KEY DEFAULT true CHECK (id),
  host             text NOT NULL CHECK (host ~ '^[A-Za-z0-9.-]{1,253}$'),
  port             integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  security         text NOT NULL CHECK (security IN ('tls', 'starttls')),
  username         text NOT NULL CHECK (length(username) <= 254),
  password_sealed  bytea,
  has_password     boolean GENERATED ALWAYS AS (password_sealed IS NOT NULL) STORED,
  from_address     text NOT NULL CHECK (from_address ~ '^[^@\s]{1,64}@[A-Za-z0-9.-]{1,253}$'),
  extra_recipients text[] NOT NULL DEFAULT '{}' CHECK (cardinality(extra_recipients) <= 5),
  weekly_report    boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES app.users (id)
);

ALTER TABLE app.weekly_reports ADD COLUMN mailed_at timestamptz;

-- Only owners see the settings, and only through the function below do they change.
ALTER TABLE app.mail_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY mail_settings_owners ON app.mail_settings FOR SELECT TO cerebro_app
  USING (authz.is_owner());
GRANT SELECT (id, host, port, security, username, has_password, from_address, extra_recipients,
              weekly_report, updated_at, updated_by)
  ON app.mail_settings TO cerebro_app;

CREATE FUNCTION app.set_mail_settings(
  p_host text, p_port integer, p_security text, p_username text, p_password_sealed bytea,
  p_from text, p_extra text[], p_weekly boolean
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_before text[];
BEGIN
  IF NOT authz.is_owner() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_extra, '{}')) e
             WHERE e !~ '^[^@\s]{1,64}@[A-Za-z0-9.-]{1,253}$') THEN
    RAISE EXCEPTION 'not an e-mail address' USING ERRCODE = '22023';
  END IF;
  SELECT extra_recipients INTO v_before FROM app.mail_settings;
  INSERT INTO app.mail_settings AS m (id, host, port, security, username, password_sealed,
                                      from_address, extra_recipients, weekly_report, updated_by)
  VALUES (true, p_host, p_port, p_security, p_username, p_password_sealed, p_from,
          coalesce(p_extra, '{}'), p_weekly, authz.uid())
  ON CONFLICT (id) DO UPDATE SET
    host = EXCLUDED.host, port = EXCLUDED.port, security = EXCLUDED.security,
    username = EXCLUDED.username,
    -- No new password given: the one kept stays.
    password_sealed = coalesce(EXCLUDED.password_sealed, m.password_sealed),
    from_address = EXCLUDED.from_address, extra_recipients = EXCLUDED.extra_recipients,
    weekly_report = EXCLUDED.weekly_report, updated_at = now(), updated_by = authz.uid();
  PERFORM audit.record_as(authz.uid(), authz.client_ip(), 'mail_settings.update', NULL, NULL,
                          jsonb_build_object('host', p_host, 'extra_recipients', p_extra,
                                             'weekly_report', p_weekly));
  -- Someone new gets the company's numbers: every owner should know.
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_extra, '{}')) e
             WHERE e <> ALL(coalesce(v_before, '{}'))) THEN
    PERFORM app.raise_alert('report_recipient_added', 'warning', authz.uid(),
                            jsonb_build_object('recipients', p_extra));
  END IF;
END
$$;

-- The routine: the latest report not mailed yet, once, with who gets it and how to send it.
CREATE FUNCTION app.take_report_mail() RETURNS TABLE (
  report_id uuid, week_start date, recipients text[], host text, port integer, security text,
  username text, password_sealed bytea, from_address text
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM authz.require_routine();
  RETURN QUERY
  WITH taken AS (
    UPDATE app.weekly_reports r SET mailed_at = now()
    WHERE r.id = (
      SELECT x.id FROM app.weekly_reports x
      WHERE x.mailed_at IS NULL AND x.made_at > now() - interval '7 days'
        AND EXISTS (SELECT 1 FROM app.mail_settings m WHERE m.weekly_report)
      ORDER BY x.week_start DESC LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING r.id, r.week_start
  )
  SELECT t.id, t.week_start,
         ARRAY(SELECT u.email FROM app.users u WHERE u.role = 'owner' AND u.status = 'active'
               ORDER BY u.email) || m.extra_recipients,
         m.host, m.port, m.security, m.username, m.password_sealed, m.from_address
  FROM taken t CROSS JOIN app.mail_settings m;
END
$$;

-- What the e-mail says: the lists that are not sensitive, and the people on them.
CREATE FUNCTION app.report_for_mail(p_report uuid) RETURNS TABLE (
  kind text, name text, created integer, finished integer, open integer, overdue integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM authz.require_routine();
  RETURN QUERY
  SELECT 'list', s.name || ' › ' || l.name, rl.created, rl.finished, rl.open, rl.overdue
  FROM app.weekly_report_lists rl
  JOIN app.lists l ON l.id = rl.list_id
  JOIN app.spaces s ON s.id = l.space_id
  WHERE rl.report_id = p_report AND NOT l.is_sensitive
  UNION ALL
  SELECT 'person', u.name, 0, sum(rp.finished)::integer, sum(rp.open)::integer,
         sum(rp.overdue)::integer
  FROM app.weekly_report_people rp
  JOIN app.lists l ON l.id = rp.list_id
  JOIN app.users u ON u.id = rp.user_id
  WHERE rp.report_id = p_report AND NOT l.is_sensitive
  GROUP BY u.name;
END
$$;

-- A test message, sent by an owner with a recent code, to themselves.
CREATE FUNCTION app.mail_transport_for_test() RETURNS TABLE (
  host text, port integer, security text, username text, password_sealed bytea, from_address text,
  recipient text
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT authz.is_owner() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  RETURN QUERY
  SELECT m.host, m.port, m.security, m.username, m.password_sealed, m.from_address, u.email
  FROM app.mail_settings m CROSS JOIN app.users u WHERE u.id = authz.uid();
END
$$;

-- A report that could not go out waits for the next round (for a week at most).
CREATE FUNCTION app.report_mail_failed(p_report uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM authz.require_routine();
  UPDATE app.weekly_reports SET mailed_at = NULL WHERE id = p_report;
END
$$;

GRANT EXECUTE ON FUNCTION
  app.set_mail_settings(text, integer, text, text, bytea, text, text[], boolean),
  app.mail_transport_for_test(),
  app.report_mail_failed(uuid),
  app.take_report_mail(),
  app.report_for_mail(uuid)
TO cerebro_app;
