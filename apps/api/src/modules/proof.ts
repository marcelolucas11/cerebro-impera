import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Vault } from '../crypto/vault.js';
import { one, run, sql, type Queryable } from '../db.js';

/*
 * A small proof of work at the sign-in (D91). After a few wrong passwords from an
 * address or for an account, the next try must carry one: the browser looks for a
 * number that, after the salt the server handed out, gives a SHA-256 starting with
 * enough zero bits. About a second for a person; for someone trying passwords by the
 * thousand, a second each. It needs no outside service and tells nobody anything.
 */

/** Zero bits the hash must start with: about 130 000 tries on average. */
export const PROOF_BITS = 17;
/** How long a handed-out puzzle stays good. */
export const PROOF_TTL_MS = 5 * 60 * 1000;
/** Wrong passwords (from the address or for the account) before a proof is asked. */
export const PROOF_AFTER_FAILURES = 3;

export interface Puzzle {
  salt: string;
  expires: number;
  bits: number;
  signature: string;
}

export interface Proof extends Puzzle {
  nonce: string;
}

function sign(vault: Vault, ip: string, salt: string, expires: number, bits: number): string {
  return vault
    .mac('login-proof', ip, `${salt}.${String(expires)}.${String(bits)}`)
    .toString('base64url');
}

export function issuePuzzle(vault: Vault, ip: string, now: number): Puzzle {
  const salt = randomBytes(16).toString('base64url');
  const expires = now + PROOF_TTL_MS;
  return { salt, expires, bits: PROOF_BITS, signature: sign(vault, ip, salt, expires, PROOF_BITS) };
}

/** Leading zero bits of a digest. */
export function zeroBits(digest: Buffer): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

export function work(salt: string, nonce: string): Buffer {
  return createHash('sha256').update(`${salt}.${nonce}`).digest();
}

/** True when the proof is the server's, for this address, unexpired, unused and done. */
export async function acceptProof(
  db: Queryable,
  vault: Vault,
  ip: string,
  proof: Proof,
  now: number,
): Promise<boolean> {
  if (proof.bits < PROOF_BITS || proof.expires < now || proof.expires > now + PROOF_TTL_MS) {
    return false;
  }
  if (!/^[A-Za-z0-9_-]{22}$/.test(proof.salt) || !/^[0-9]{1,15}$/.test(proof.nonce)) return false;
  const expected = Buffer.from(sign(vault, ip, proof.salt, proof.expires, proof.bits));
  const given = Buffer.from(proof.signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  if (zeroBits(work(proof.salt, proof.nonce)) < proof.bits) return false;
  // Used once: the salt is kept until the puzzle would have expired anyway.
  await run(db, sql`DELETE FROM auth.used_proofs WHERE expires_at < now()`);
  const kept = await one<{ salt: string }>(
    db,
    sql`INSERT INTO auth.used_proofs (salt, expires_at)
        VALUES (${proof.salt}, to_timestamp(${proof.expires / 1000}))
        ON CONFLICT (salt) DO NOTHING RETURNING salt`,
  );
  return kept !== undefined;
}

/** Whether the address or the account went wrong often enough lately to be asked for one. */
export async function proofNeeded(db: Queryable, keys: string[]): Promise<boolean> {
  const row = await one<{ needed: boolean }>(
    db,
    sql`SELECT EXISTS (
          SELECT 1 FROM auth.throttle
          WHERE key = ANY(${keys}::text[]) AND failures >= ${PROOF_AFTER_FAILURES}
            AND last_failure_at > now() - interval '60 minutes'
        ) AS needed`,
  );
  return row?.needed === true;
}
