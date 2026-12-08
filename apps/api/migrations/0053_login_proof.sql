-- =============================================================================
-- Proof of work at the sign-in (D91).
--
-- After a few wrong passwords from an address or for an account, the next try
-- must bring a small proof of work, solved in the browser. Each proof is used
-- once: its salt is kept here until it expires.
-- =============================================================================

CREATE TABLE auth.used_proofs (
  salt       text PRIMARY KEY CHECK (salt ~ '^[A-Za-z0-9_-]{22}$'),
  expires_at timestamptz NOT NULL
);
CREATE INDEX used_proofs_expiry_idx ON auth.used_proofs (expires_at);

ALTER TABLE auth.used_proofs ENABLE ROW LEVEL SECURITY;
CREATE POLICY auth_all ON auth.used_proofs FOR ALL TO cerebro_auth USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON auth.used_proofs TO cerebro_auth;
