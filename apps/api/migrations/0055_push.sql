-- =============================================================================
-- Notices on the phone (Web Push), D51/D93.
--
-- Each person turns them on per device and chooses which kinds. What goes out is
-- what the notices page already shows; the text is sealed for that browser alone
-- (the push service sees nothing), and an item of a sensitive list goes out with
-- no title at all. Each notice goes out once, and only within the hour.
-- =============================================================================

CREATE TABLE app.push_subscriptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES app.users (id) ON DELETE CASCADE,
  endpoint   text NOT NULL UNIQUE CHECK (endpoint ~ '^https://' AND length(endpoint) <= 1024),
  p256dh     text NOT NULL CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth       text NOT NULL CHECK (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  failures   integer NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user_idx ON app.push_subscriptions (user_id);

-- Which kinds each person wants on the phone; all of them until they choose.
CREATE TABLE app.push_preferences (
  user_id uuid PRIMARY KEY REFERENCES app.users (id) ON DELETE CASCADE,
  kinds   text[] NOT NULL CHECK (kinds <@ ARRAY['mentioned', 'assigned', 'commented', 'due_today',
                                                'overdue', 'automation']::text[])
);

ALTER TABLE app.notifications ADD COLUMN pushed_at timestamptz;

-- Each person sees and changes only their own.
ALTER TABLE app.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.push_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY push_subscriptions_own ON app.push_subscriptions FOR ALL TO cerebro_app
  USING (user_id = authz.uid()) WITH CHECK (user_id = authz.uid());
CREATE POLICY push_preferences_own ON app.push_preferences FOR ALL TO cerebro_app
  USING (user_id = authz.uid()) WITH CHECK (user_id = authz.uid());
GRANT SELECT, DELETE ON app.push_subscriptions TO cerebro_app;
GRANT INSERT (user_id, endpoint, p256dh, auth) ON app.push_subscriptions TO cerebro_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.push_preferences TO cerebro_app;

-- A person keeps at most ten devices with notices on.
CREATE FUNCTION app.push_subscriptions_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (SELECT count(*) FROM app.push_subscriptions WHERE user_id = NEW.user_id) >= 10 THEN
    RAISE EXCEPTION 'too many devices with notices' USING ERRCODE = 'CB003';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER push_subscriptions_limit BEFORE INSERT ON app.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.push_subscriptions_limit();

-- The routine takes what is due to go out, once: unsent notices of the last hour,
-- for a person and a kind they want, with one row per device.
CREATE FUNCTION app.take_pushes(p_limit integer) RETURNS TABLE (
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
        AND EXISTS (SELECT 1 FROM app.push_subscriptions s WHERE s.user_id = x.user_id)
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
  JOIN app.items i ON i.id = d.item_id
  JOIN app.lists l ON l.id = i.list_id;
END
$$;

-- What the push service said: gone for good, or another failure (five in a row and it goes).
CREATE FUNCTION app.push_answered(p_endpoint text, p_ok boolean, p_gone boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM authz.require_routine();
  IF p_gone THEN
    DELETE FROM app.push_subscriptions WHERE endpoint = p_endpoint;
  ELSIF p_ok THEN
    UPDATE app.push_subscriptions SET failures = 0 WHERE endpoint = p_endpoint;
  ELSE
    UPDATE app.push_subscriptions SET failures = failures + 1 WHERE endpoint = p_endpoint;
    DELETE FROM app.push_subscriptions WHERE endpoint = p_endpoint AND failures >= 5;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION app.take_pushes(integer), app.push_answered(text, boolean, boolean)
TO cerebro_app;
