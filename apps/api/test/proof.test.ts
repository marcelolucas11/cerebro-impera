import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROOF_BITS, PROOF_TTL_MS, work, zeroBits, type Puzzle } from '../src/modules/proof.js';
import {
  Browser,
  createTestEnv,
  setUpOwner,
  solvePuzzle,
  type Person,
  type TestEnv,
} from './support/env.js';

/*
 * The proof of work at the sign-in (D91): asked after a few wrong passwords from
 * an address or for an account, and only then; without it the password is not
 * even looked at; each proof is the server's, for this address, used once.
 */

interface ErrorBody {
  error: { code: string };
}

let env: TestEnv;
let owner: Person;

/** A browser that answers the puzzle only when the test says so. */
function stranger(address: string): Browser {
  const browser = new Browser(env.app);
  browser.solvesProofs = false;
  browser.remoteAddress = address;
  return browser;
}

async function failTimes(browser: Browser, email: string, times: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i += 1) {
    const answer = await browser.post('/api/auth/login', {
      email,
      password: `errada-${i}-xyz-123`,
    });
    statuses.push(answer.status);
  }
  return statuses;
}

async function puzzle(browser: Browser): Promise<Puzzle> {
  const answer = await browser.get<Puzzle>('/api/auth/proof');
  expect(answer.status).toBe(200);
  expect(answer.headers['cache-control']).toBe('no-store');
  return answer.body;
}

beforeAll(async () => {
  env = await createTestEnv();
  owner = await setUpOwner(env);
});
afterAll(async () => {
  await env.close();
});

describe('a few wrong passwords from one address', () => {
  it('ask for a proof from then on, before the password is even looked at', async () => {
    const browser = stranger('198.51.100.10');
    expect(await failTimes(browser, 'ninguem@exemplo.test', 3)).toEqual([401, 401, 401]);
    // Now even the right password, for another account, needs the proof first.
    const asked = await browser.post<ErrorBody>('/api/auth/login', {
      email: owner.email,
      password: owner.password,
    });
    expect(asked.status).toBe(428);
    expect(asked.body.error.code).toBe('proof_required');
    // And that try was not counted as a failure.
    const counted = await env.admin.query<{ failures: number }>(
      `SELECT failures FROM auth.throttle WHERE key LIKE 'account:%'`,
    );
    expect(counted.rows).toEqual([]);

    const solved = solvePuzzle(await puzzle(browser));
    const done = await browser.post<{ next: string }>('/api/auth/login', {
      email: owner.email,
      password: owner.password,
      proof: solved,
    });
    expect(done.status).toBe(200);
    expect(done.body.next).toBe('totp');

    // Used once.
    const again = await browser.post<ErrorBody>('/api/auth/login', {
      email: owner.email,
      password: owner.password,
      proof: solved,
    });
    expect(again.status).toBe(428);
  });

  it('leave other addresses alone', async () => {
    const elsewhere = stranger('198.51.100.11');
    const answer = await elsewhere.post('/api/auth/login', {
      email: 'outra@exemplo.test',
      password: 'qualquer-coisa-123', // gitleaks:allow (senha fictícia de teste)
    });
    expect(answer.status).toBe(401);
  });
});

describe('a few wrong passwords for one account', () => {
  it('ask for a proof for that account, from any address', async () => {
    const one = stranger('198.51.100.20');
    const other = stranger('198.51.100.21');
    await failTimes(one, 'alvo@exemplo.test', 2);
    await failTimes(other, 'alvo@exemplo.test', 1);
    const fresh = stranger('198.51.100.22');
    const asked = await fresh.post<ErrorBody>('/api/auth/login', {
      email: 'alvo@exemplo.test',
      password: 'mais-uma-tentativa-1',
    });
    expect(asked.status).toBe(428);
    // The proof only buys the try: a wrong password is still wrong, and counted.
    const tried = await fresh.post('/api/auth/login', {
      email: 'alvo@exemplo.test',
      password: 'mais-uma-tentativa-1',
      proof: solvePuzzle(await puzzle(fresh)),
    });
    expect(tried.status).toBe(401);
  });

  it('stop asking an hour after the last wrong one', async () => {
    await env.admin.query(
      `UPDATE auth.throttle SET last_failure_at = now() - interval '61 minutes'
       WHERE key NOT LIKE 'ip:%'`,
    );
    const later = stranger('198.51.100.23');
    const answer = await later.post('/api/auth/login', {
      email: 'alvo@exemplo.test',
      password: 'tentativa-depois-1',
    });
    expect(answer.status).toBe(401);
  });
});

describe('a proof', () => {
  const asking = async (address: string): Promise<Browser> => {
    const browser = stranger(address);
    await failTimes(browser, `ninguem-${address}@exemplo.test`, 3);
    return browser;
  };
  const tryWith = (browser: Browser, proof: unknown) =>
    browser.post<ErrorBody>('/api/auth/login', {
      email: owner.email,
      password: owner.password,
      proof,
    });

  it('made for another address is refused', async () => {
    const here = await asking('198.51.100.30');
    const there = stranger('198.51.100.31');
    const solved = solvePuzzle(await puzzle(there));
    expect((await tryWith(here, solved)).status).toBe(428);
  });

  it('with less work, a forged signature, or past its time is refused', async () => {
    const browser = await asking('198.51.100.40');
    const handed = await puzzle(browser);
    expect(handed.bits).toBe(PROOF_BITS);

    // A nonce that does not do the work.
    let lazy = 0;
    while (zeroBits(work(handed.salt, String(lazy))) >= handed.bits) lazy += 1;
    expect((await tryWith(browser, { ...handed, nonce: String(lazy) })).status).toBe(428);

    // Asking for less work than the server set.
    const easier = solvePuzzle({ ...handed, bits: 4 });
    expect((await tryWith(browser, easier)).status).toBe(428);

    // Someone else's signature.
    const solved = solvePuzzle(handed);
    const forged = {
      ...solved,
      signature: solved.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')),
    };
    expect((await tryWith(browser, forged)).status).toBe(428);

    // Past its time.
    env.clock.advance(PROOF_TTL_MS + 1000);
    expect((await tryWith(browser, solved)).status).toBe(428);
  });

  it('signed by the server for less work than it now asks is refused', async () => {
    const browser = await asking('198.51.100.60');
    const handed = await puzzle(browser);
    const bits = 4;
    const signature = env.deps.vault
      .mac(
        'login-proof',
        '198.51.100.60',
        `${handed.salt}.${String(handed.expires)}.${String(bits)}`,
      )
      .toString('base64url');
    expect((await tryWith(browser, solvePuzzle({ ...handed, bits, signature }))).status).toBe(428);
  });

  it('that is right opens the way to the second factor', async () => {
    const browser = await asking('198.51.100.50');
    const answer = await tryWith(browser, solvePuzzle(await puzzle(browser)));
    expect(answer.status).toBe(200);
  });
});

describe('counting zero bits', () => {
  it('counts from the first bit of the first byte', () => {
    expect(zeroBits(Buffer.from([0x80, 0]))).toBe(0);
    expect(zeroBits(Buffer.from([0x01, 0xff]))).toBe(7);
    expect(zeroBits(Buffer.from([0, 0, 0x1f, 0xff]))).toBe(19);
    expect(zeroBits(Buffer.alloc(32))).toBe(256);
  });
});
