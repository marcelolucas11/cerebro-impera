import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { requireStepUp, type Actor } from '../actor.js';
import { inTransaction, one, rows, run, sql, type Queryable } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, conflict, notFound } from '../http/errors.js';

/*
 * Passkeys as a second factor at the sign-in (D92). Added from "Minha conta"
 * with a recent code; used after the password instead of the authenticator
 * code. Each challenge is the server's, kept with the sign-in or the session,
 * and used once. The authenticator stays: it is the way back in.
 */

/** A person keeps at most this many. */
export const MAX_PASSKEYS = 10;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface PasskeyView {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

function relyingParty(deps: Deps): { id: string; origin: string } {
  const origin = deps.config.publicOrigin;
  return { id: new URL(origin).hostname, origin };
}

const newChallenge = (): string => randomBytes(32).toString('base64url');

export async function listPasskeys(db: Queryable, actor: Actor): Promise<PasskeyView[]> {
  const found = await rows<{
    id: string;
    name: string;
    created_at: Date;
    last_used_at: Date | null;
  }>(
    db,
    sql`SELECT id, name, created_at, last_used_at FROM auth.passkeys
        WHERE user_id = ${actor.userId} ORDER BY created_at`,
  );
  return found.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

export async function registrationOptions(
  deps: Deps,
  actor: Actor,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  requireStepUp(actor);
  const db = deps.pools.auth;
  const existing = await rows<{ id: string; transports: string[] }>(
    db,
    sql`SELECT id, transports FROM auth.passkeys WHERE user_id = ${actor.userId}`,
  );
  if (existing.length >= MAX_PASSKEYS) throw conflict('too_many_passkeys');
  const settings = await one<{ instance_name: string }>(
    db,
    sql`SELECT instance_name FROM app.instance_settings`,
  );
  const challenge = newChallenge();
  await run(
    db,
    sql`INSERT INTO auth.passkey_registrations (session_id, challenge, expires_at)
        VALUES (${actor.sessionId}, ${challenge}, now() + make_interval(secs => ${CHALLENGE_TTL_MS / 1000}))
        ON CONFLICT (session_id) DO UPDATE
          SET challenge = EXCLUDED.challenge, expires_at = EXCLUDED.expires_at,
              consumed_at = NULL`,
  );
  return generateRegistrationOptions({
    rpName: settings?.instance_name ?? 'Cérebro',
    rpID: relyingParty(deps).id,
    userName: actor.email,
    userDisplayName: actor.name,
    userID: Buffer.from(actor.userId.replace(/-/g, ''), 'hex'),
    challenge: Buffer.from(challenge, 'base64url'),
    attestationType: 'none',
    excludeCredentials: existing.map((key) => ({
      id: key.id,
      transports: key.transports as AuthenticatorTransport[],
    })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    timeout: CHALLENGE_TTL_MS,
  });
}

export async function addPasskey(
  deps: Deps,
  actor: Actor,
  ip: string | null,
  name: string,
  response: RegistrationResponseJSON,
): Promise<PasskeyView> {
  requireStepUp(actor);
  const db = deps.pools.auth;
  // The challenge is used once, whatever the answer. Taking it is what lets the database
  // accept the new key, right after, for this person alone (D98).
  const pending = await one<{ challenge: string }>(
    db,
    sql`UPDATE auth.passkey_registrations SET consumed_at = now()
        WHERE session_id = ${actor.sessionId} AND expires_at > now() AND consumed_at IS NULL
        RETURNING challenge`,
  );
  if (!pending) throw badRequest('passkey_expired');
  const party = relyingParty(deps);
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: party.origin,
      expectedRPID: party.id,
      requireUserVerification: false,
    });
  } catch {
    throw badRequest('passkey_refused');
  }
  if (!verified.verified) throw badRequest('passkey_refused');
  const credential = verified.registrationInfo.credential;
  const added = await inTransaction(db, async (tx) => {
    const count = await one<{ count: number }>(
      tx,
      sql`SELECT count(*)::int AS count FROM auth.passkeys WHERE user_id = ${actor.userId}`,
    );
    if ((count?.count ?? 0) >= MAX_PASSKEYS) throw conflict('too_many_passkeys');
    const row = await one<{ id: string; name: string; created_at: Date }>(
      tx,
      sql`INSERT INTO auth.passkeys (id, user_id, public_key, counter, transports, name)
          VALUES (${credential.id}, ${actor.userId}, ${Buffer.from(credential.publicKey)},
                  ${credential.counter}, ${credential.transports ?? []}, ${name})
          ON CONFLICT (id) DO NOTHING
          RETURNING id, name, created_at`,
    );
    if (!row) throw conflict('already_exists');
    await run(
      tx,
      sql`DELETE FROM auth.passkey_registrations WHERE session_id = ${actor.sessionId}`,
    );
    await run(
      tx,
      sql`SELECT audit.record_as(${actor.userId}, ${ip}::inet, 'passkey.added',
                                 'user', ${actor.userId}, ${JSON.stringify({ name })}::jsonb)`,
    );
    return row;
  });
  return { id: added.id, name: added.name, createdAt: added.created_at, lastUsedAt: null };
}

export async function removePasskey(
  deps: Deps,
  actor: Actor,
  ip: string | null,
  id: string,
): Promise<void> {
  requireStepUp(actor);
  const db = deps.pools.auth;
  const removed = await run(
    db,
    sql`DELETE FROM auth.passkeys WHERE id = ${id} AND user_id = ${actor.userId}`,
  );
  if (removed !== 1) throw notFound();
  await run(
    db,
    sql`SELECT audit.record_as(${actor.userId}, ${ip}::inet, 'passkey.removed',
                               'user', ${actor.userId})`,
  );
}

/** Whether this person has any passkey: the sign-in offers it only then. */
export async function hasPasskeys(db: Queryable, userId: string): Promise<boolean> {
  const row = await one<{ has: boolean }>(
    db,
    sql`SELECT EXISTS (SELECT 1 FROM auth.passkeys WHERE user_id = ${userId}) AS has`,
  );
  return row?.has === true;
}

/** The options for signing in with a passkey, tied to this sign-in. */
export async function signInOptions(
  deps: Deps,
  challengeId: string,
  userId: string,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const db = deps.pools.auth;
  const keys = await rows<{ id: string; transports: string[] }>(
    db,
    sql`SELECT id, transports FROM auth.passkeys WHERE user_id = ${userId}`,
  );
  if (keys.length === 0) throw notFound();
  const challenge = newChallenge();
  await run(
    db,
    sql`UPDATE auth.login_challenges SET passkey_challenge = ${challenge} WHERE id = ${challengeId}`,
  );
  return generateAuthenticationOptions({
    rpID: relyingParty(deps).id,
    challenge: Buffer.from(challenge, 'base64url'),
    allowCredentials: keys.map((key) => ({
      id: key.id,
      transports: key.transports as AuthenticatorTransport[],
    })),
    userVerification: 'preferred',
    timeout: CHALLENGE_TTL_MS,
  });
}

/** True when the answer comes from one of this person's passkeys, for this sign-in, once. */
export async function checkPasskey(
  deps: Deps,
  challengeId: string | null,
  userId: string,
  response: AuthenticationResponseJSON,
): Promise<boolean> {
  if (challengeId === null) return false;
  const db = deps.pools.auth;
  // Taken away as it is read: one answer per challenge.
  const taken = await one<{ challenge: string | null }>(
    db,
    sql`UPDATE auth.login_challenges c SET passkey_challenge = NULL
        FROM (SELECT passkey_challenge FROM auth.login_challenges WHERE id = ${challengeId}
              FOR UPDATE) old
        WHERE c.id = ${challengeId}
        RETURNING old.passkey_challenge AS challenge`,
  );
  if (!taken?.challenge) return false;
  const key = await one<{ id: string; public_key: Buffer; counter: string; transports: string[] }>(
    db,
    sql`SELECT id, public_key, counter, transports FROM auth.passkeys
        WHERE id = ${response.id} AND user_id = ${userId}`,
  );
  if (!key) return false;
  const party = relyingParty(deps);
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: taken.challenge,
      expectedOrigin: party.origin,
      expectedRPID: party.id,
      credential: {
        id: key.id,
        publicKey: new Uint8Array(key.public_key),
        counter: Number(key.counter),
        transports: key.transports,
      },
      requireUserVerification: false,
    });
  } catch {
    return false;
  }
  if (!verified.verified) return false;
  // A counter that goes back means a copied key: refused (one that stays at 0 never counts).
  const moved = await run(
    db,
    sql`UPDATE auth.passkeys SET counter = ${verified.authenticationInfo.newCounter},
          last_used_at = now()
        WHERE id = ${key.id}
          AND (${verified.authenticationInfo.newCounter}::bigint > counter
               OR (${verified.authenticationInfo.newCounter}::bigint = 0 AND counter = 0))`,
  );
  return moved === 1;
}
