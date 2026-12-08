import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { solve, zeroBits } from '../src/proof.js';

describe('the proof of work of the sign-in', () => {
  it('counts zero bits from the first bit of the first byte', () => {
    expect(zeroBits(new Uint8Array([0x80, 0]))).toBe(0);
    expect(zeroBits(new Uint8Array([0x01, 0xff]))).toBe(7);
    expect(zeroBits(new Uint8Array([0, 0, 0x1f, 0xff]))).toBe(19);
    expect(zeroBits(new Uint8Array(32))).toBe(256);
  });

  it('finds a number the server accepts: the same hash, with enough zero bits', async () => {
    const puzzle = { salt: 'AAAAAAAAAAAAAAAAAAAAAA', expires: 1, bits: 12, signature: 'x' };
    const proof = await solve(puzzle);
    expect(proof).toMatchObject(puzzle);
    const digest = createHash('sha256').update(`${puzzle.salt}.${proof.nonce}`).digest();
    expect(zeroBits(new Uint8Array(digest))).toBeGreaterThanOrEqual(12);
  });
});
