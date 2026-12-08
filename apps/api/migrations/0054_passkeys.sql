-- =============================================================================
-- Passkeys as a second factor at the sign-in (D92).
--
-- A person may add passkeys (on the phone, the computer or a security key) and
-- use one instead of the authenticator code when signing in. The password is
-- still asked first; the authenticator stays the way back in.
-- =============================================================================

CREATE TABLE auth.passkeys (
  id           text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]+$' AND length(id) BETWEEN 16 AND 1400),
  user_id      uuid NOT NULL REFERENCES app.users (id) ON DELETE CASCADE,
  public_key   bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 16 AND 2048),
  counter      bigint NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports   text[] NOT NULL DEFAULT '{}' CHECK (cardinality(transports) <= 8),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_user_idx ON auth.passkeys (user_id);

-- The challenge a sign-in gives a passkey, kept with the sign-in itself.
ALTER TABLE auth.login_challenges ADD COLUMN passkey_challenge text
  CHECK (passkey_challenge ~ '^[A-Za-z0-9_-]{43}$');
GRANT UPDATE (passkey_challenge) ON auth.login_challenges TO cerebro_auth;

-- The challenge of a passkey being added, kept with the session adding it.
CREATE TABLE auth.passkey_registrations (
  session_id uuid PRIMARY KEY REFERENCES auth.sessions (id) ON DELETE CASCADE,
  challenge  text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL
);

ALTER TABLE auth.passkeys ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.passkey_registrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY auth_all ON auth.passkeys FOR ALL TO cerebro_auth USING (true) WITH CHECK (true);
CREATE POLICY auth_all ON auth.passkey_registrations FOR ALL TO cerebro_auth
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.passkeys, auth.passkey_registrations TO cerebro_auth;

-- The login service may now also record a passkey added or removed.
CREATE OR REPLACE FUNCTION audit.record_as(
  p_actor uuid, p_ip inet, p_action text, p_target_type text DEFAULT NULL,
  p_target_id text DEFAULT NULL, p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- The routines write their own entries through here too, from inside the
  -- database; the login service, the only one allowed to call it, writes these.
  IF session_user = 'cerebro_auth' AND (p_action IS NULL OR p_action NOT IN (
       'login.failed', 'login.succeeded', 'device.pending', 'instance.setup_completed',
       'invite.accepted', 'totp.enrolled', 'recovery_code.used', 'session.step_up',
       'password.changed', 'passkey.added', 'passkey.removed')
     OR (p_target_type IS NOT NULL AND p_target_type NOT IN ('user', 'device', 'session'))
     OR char_length(coalesce(p_target_id, '')) > 100
     OR octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > 8192) THEN
    RAISE EXCEPTION 'not an entry for the record' USING ERRCODE = '22023';
  END IF;
  RETURN audit.append_entry(p_actor, NULL, p_ip, p_action, p_target_type, p_target_id,
                            p_metadata);
END
$$;
