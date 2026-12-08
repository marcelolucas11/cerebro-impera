-- =============================================================================
-- Third independent review (D98): what the database itself now holds for the
-- passkeys, the mail server and the notices on the phone.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Passkeys: only the person's own session, with a code shown recently
-- ---------------------------------------------------------------------------

-- A live session of this person that showed a code within the step-up window.
CREATE FUNCTION auth.session_confirmed(p_session uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.sessions s CROSS JOIN app.instance_settings i
    WHERE s.id = p_session AND s.user_id = p_user
      AND s.revoked_at IS NULL AND s.expires_at > now()
      AND s.step_up_at > now() - make_interval(mins => i.step_up_minutes)
  )
$$;
REVOKE EXECUTE ON FUNCTION auth.session_confirmed(uuid, uuid) FROM PUBLIC;

-- Adding a passkey takes a challenge the session asked for; taking it marks it used.
ALTER TABLE auth.passkey_registrations ADD COLUMN consumed_at timestamptz;

CREATE FUNCTION auth.passkey_registrations_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid;
BEGIN
  IF session_user <> 'cerebro_auth' OR TG_OP = 'DELETE' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.challenge = OLD.challenge THEN
    -- Only taking it, once, now.
    IF NEW.session_id <> OLD.session_id OR NEW.expires_at <> OLD.expires_at
       OR OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
    END IF;
    RETURN NEW;
  END IF;
  -- A new challenge: for a session that showed a code recently, short-lived, not yet taken.
  SELECT s.user_id INTO v_user FROM auth.sessions s WHERE s.id = NEW.session_id;
  IF v_user IS NULL OR NOT auth.session_confirmed(NEW.session_id, v_user)
     OR NEW.consumed_at IS NOT NULL OR NEW.expires_at > now() + interval '10 minutes'
     OR (TG_OP = 'UPDATE' AND NEW.session_id <> OLD.session_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard BEFORE INSERT OR UPDATE ON auth.passkey_registrations
  FOR EACH ROW EXECUTE FUNCTION auth.passkey_registrations_guard();
REVOKE EXECUTE ON FUNCTION auth.passkey_registrations_guard() FROM PUBLIC;

-- A passkey comes in only right after the person's own session took its challenge;
-- afterwards only its counter moves (forward); it goes only with a code shown
-- recently, or when an invite or reset is used.
CREATE FUNCTION auth.passkeys_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
BEGIN
  IF session_user <> 'cerebro_auth' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM auth.passkey_registrations r JOIN auth.sessions s ON s.id = r.session_id
      WHERE s.user_id = v_user AND r.consumed_at > now() - interval '5 minutes'
        AND auth.session_confirmed(s.id, v_user)
    ) THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.user_id, NEW.public_key, NEW.transports, NEW.name, NEW.created_at)
         IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.public_key, OLD.transports, OLD.name,
                           OLD.created_at)
       OR NOT (NEW.counter > OLD.counter OR (NEW.counter = 0 AND OLD.counter = 0)) THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM auth.invites i WHERE i.user_id = v_user AND i.used_at = now())
     OR EXISTS (SELECT 1 FROM auth.sessions s
                WHERE s.user_id = v_user AND auth.session_confirmed(s.id, v_user)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
END
$$;
CREATE TRIGGER guard BEFORE INSERT OR UPDATE OR DELETE ON auth.passkeys
  FOR EACH ROW EXECUTE FUNCTION auth.passkeys_guard();
REVOKE EXECUTE ON FUNCTION auth.passkeys_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. The mail server: the password stays with the server it was given for
-- ---------------------------------------------------------------------------

-- Only the ports mail servers take, and a name, never an address or a name of this network.
ALTER TABLE app.mail_settings
  ADD CONSTRAINT mail_settings_port_check2 CHECK (port IN (25, 465, 587, 2525)),
  ADD CONSTRAINT mail_settings_host_name CHECK (
    host ~ '^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$' AND host !~ '^[0-9.]+$'
    AND lower(host) NOT IN ('localhost', 'localhost.localdomain')
    AND lower(host) !~ '\.(local|internal|localhost|lan|home|corp)$'
  );

CREATE OR REPLACE FUNCTION app.set_mail_settings(
  p_host text, p_port integer, p_security text, p_username text, p_password_sealed bytea,
  p_from text, p_extra text[], p_weekly boolean
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_before app.mail_settings;
BEGIN
  IF NOT authz.is_owner() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  PERFORM authz.require_step_up();
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_extra, '{}')) e
             WHERE e !~ '^[^@\s]{1,64}@[A-Za-z0-9.-]{1,253}$') THEN
    RAISE EXCEPTION 'not an e-mail address' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_before FROM app.mail_settings FOR UPDATE;
  INSERT INTO app.mail_settings AS m (id, host, port, security, username, password_sealed,
                                      from_address, extra_recipients, weekly_report, updated_by)
  VALUES (true, p_host, p_port, p_security, p_username, p_password_sealed, p_from,
          coalesce(p_extra, '{}'), p_weekly, authz.uid())
  ON CONFLICT (id) DO UPDATE SET
    host = EXCLUDED.host, port = EXCLUDED.port, security = EXCLUDED.security,
    username = EXCLUDED.username,
    -- No new password: the one kept stays, but only for the same server and account. Sent
    -- anywhere else, it would hand the company's mailbox to whoever runs that server.
    password_sealed = CASE
      WHEN EXCLUDED.password_sealed IS NOT NULL THEN EXCLUDED.password_sealed
      WHEN (lower(m.host), m.port, m.username)
           IS DISTINCT FROM (lower(EXCLUDED.host), EXCLUDED.port, EXCLUDED.username) THEN NULL
      ELSE m.password_sealed
    END,
    from_address = EXCLUDED.from_address, extra_recipients = EXCLUDED.extra_recipients,
    weekly_report = EXCLUDED.weekly_report, updated_at = now(), updated_by = authz.uid();
  PERFORM audit.record_as(authz.uid(), authz.client_ip(), 'mail_settings.update', NULL, NULL,
                          jsonb_build_object('host', p_host, 'port', p_port,
                                             'extra_recipients', p_extra,
                                             'weekly_report', p_weekly));
  -- Someone new gets the company's numbers: every owner should know.
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_extra, '{}')) e
             WHERE e <> ALL(coalesce(v_before.extra_recipients, '{}'))) THEN
    PERFORM app.raise_alert('report_recipient_added', 'warning', authz.uid(),
                            jsonb_build_object('recipients', p_extra));
  END IF;
  -- And when the report starts going out through another server.
  IF v_before.id IS NOT NULL AND (lower(v_before.host), v_before.port, v_before.username)
       IS DISTINCT FROM (lower(p_host), p_port, p_username) THEN
    PERFORM app.raise_alert('mail_server_changed', 'warning', authz.uid(),
                            jsonb_build_object('from', v_before.host, 'to', p_host));
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. Notices on the phone end with the device's session
-- ---------------------------------------------------------------------------

-- Each device with notices on is the device of the session that turned them on. Rows
-- from before this did not say which, so they go: turning notices on again is one click.
DELETE FROM app.push_subscriptions;
ALTER TABLE app.push_subscriptions
  ADD COLUMN device_id uuid NOT NULL REFERENCES auth.devices (id) ON DELETE CASCADE;
CREATE INDEX push_subscriptions_device_idx ON app.push_subscriptions (device_id);
REVOKE INSERT (user_id, endpoint, p256dh, auth) ON app.push_subscriptions FROM cerebro_app;

-- Turning notices on: for this session's device. The browser that holds the address is the
-- one asking (only it and the push service know it), so it takes the address over from
-- whoever had it on this browser before.
CREATE FUNCTION app.push_subscribe(p_endpoint text, p_p256dh text, p_auth text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_device uuid;
BEGIN
  SELECT s.device_id INTO v_device FROM auth.sessions s
  WHERE s.id = authz.session_id() AND s.user_id = authz.uid() AND s.revoked_at IS NULL;
  IF v_device IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'CB001';
  END IF;
  DELETE FROM app.push_subscriptions WHERE endpoint = p_endpoint;
  INSERT INTO app.push_subscriptions (user_id, device_id, endpoint, p256dh, auth)
  VALUES (authz.uid(), v_device, p_endpoint, p_p256dh, p_auth);
END
$$;
REVOKE EXECUTE ON FUNCTION app.push_subscribe(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.push_subscribe(text, text, text) TO cerebro_app;

-- Signing out, a session ended by someone else, an access reset: the device stops getting
-- the person's notices. So does a device that is no longer approved.
CREATE FUNCTION app.push_end_with_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM app.push_subscriptions WHERE device_id = NEW.device_id AND user_id = NEW.user_id;
  RETURN NULL;
END
$$;
CREATE TRIGGER push_end AFTER UPDATE OF revoked_at ON auth.sessions
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION app.push_end_with_session();
REVOKE EXECUTE ON FUNCTION app.push_end_with_session() FROM PUBLIC;

CREATE FUNCTION app.push_end_with_device() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM app.push_subscriptions WHERE device_id = NEW.id;
  RETURN NULL;
END
$$;
CREATE TRIGGER push_end AFTER UPDATE OF status ON auth.devices
  FOR EACH ROW WHEN (NEW.status <> 'approved')
  EXECUTE FUNCTION app.push_end_with_device();
REVOKE EXECUTE ON FUNCTION app.push_end_with_device() FROM PUBLIC;

-- What goes out, only to devices still approved.
CREATE OR REPLACE FUNCTION app.take_pushes(p_limit integer) RETURNS TABLE (
  notification_id bigint, endpoint text, p256dh text, auth text, kind text,
  item_id uuid, list_id uuid, title text
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM authz.require_routine();
  RETURN QUERY
  WITH due AS (
    UPDATE app.notifications n SET pushed_at = now()
    WHERE n.id IN (
      SELECT x.id FROM app.notifications x
      WHERE x.pushed_at IS NULL AND x.read_at IS NULL
        AND x.created_at > now() - interval '1 hour'
        AND EXISTS (SELECT 1 FROM app.push_subscriptions s
                    JOIN auth.devices d ON d.id = s.device_id AND d.status = 'approved'
                    WHERE s.user_id = x.user_id)
        -- Only to whoever still may see the item, with an account in use.
        AND EXISTS (SELECT 1 FROM app.users u WHERE u.id = x.user_id AND u.status = 'active')
        AND authz.item_visible_to(x.user_id, x.item_id)
        AND x.kind = ANY(coalesce(
          (SELECT p.kinds FROM app.push_preferences p WHERE p.user_id = x.user_id),
          ARRAY['mentioned', 'assigned', 'commented', 'due_today', 'overdue', 'automation']))
      ORDER BY x.id
      LIMIT least(greatest(p_limit, 1), 500)
      FOR UPDATE SKIP LOCKED
    )
    RETURNING n.id, n.user_id, n.kind, n.item_id
  )
  SELECT d.id, s.endpoint, s.p256dh, s.auth, d.kind, d.item_id, i.list_id,
         CASE WHEN l.is_sensitive THEN NULL ELSE i.title END
  FROM due d
  JOIN app.push_subscriptions s ON s.user_id = d.user_id
  JOIN auth.devices dv ON dv.id = s.device_id AND dv.status = 'approved'
  JOIN app.items i ON i.id = d.item_id
  JOIN app.lists l ON l.id = i.list_id;
END
$$;
