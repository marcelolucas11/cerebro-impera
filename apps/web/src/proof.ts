/*
 * The small proof of work the sign-in asks for after a few wrong passwords (D91): find a
 * number that, after the server's salt, gives a SHA-256 starting with enough zero bits.
 * About a second here; for a robot trying passwords by the thousand, a second each.
 */

export interface Puzzle {
  salt: string;
  expires: number;
  bits: number;
  signature: string;
}

export type Proof = Puzzle & { nonce: string };

/** Hashes tried at a time, so the page stays responsive between batches. */
const BATCH = 2048;

export function zeroBits(digest: Uint8Array): number {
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

export async function solve(puzzle: Puzzle): Promise<Proof> {
  const encoder = new TextEncoder();
  for (let start = 0; start < Number.MAX_SAFE_INTEGER; start += BATCH) {
    const digests = await Promise.all(
      Array.from({ length: BATCH }, (_, offset) =>
        crypto.subtle.digest('SHA-256', encoder.encode(`${puzzle.salt}.${String(start + offset)}`)),
      ),
    );
    const found = digests.findIndex((digest) => zeroBits(new Uint8Array(digest)) >= puzzle.bits);
    if (found !== -1) return { ...puzzle, nonce: String(start + found) };
  }
  throw new Error('no proof found');
}
