import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SoftwarePasskey,
  type CreationOptions,
  type RequestOptions,
} from './support/authenticator.js';
import {
  addPerson,
  codeFor,
  createTestEnv,
  expireStepUp,
  ORIGIN,
  setUpOwner,
  signIn,
  type Person,
  type TestEnv,
} from './support/env.js';
import { attempt, connectAs } from './support/scenario.js';

/*
 * Passkeys as a second factor at the sign-in (D92): added with a recent code,
 * used after the password instead of the authenticator code, each answer good
 * for one sign-in of one person, and gone when access is reset.
 */

interface ErrorBody {
  error: { code: string };
}

let env: TestEnv;
let owner: Person;
let bruno: Person;

async function confirm(person: Person): Promise<void> {
  const answer = await person.browser.post('/api/auth/step-up', { code: codeFor(env, person) });
  env.clock.advance();
  expect(answer.status).toBe(200);
}

async function addKey(person: Person, name = 'Celular'): Promise<SoftwarePasskey> {
  const key = new SoftwarePasskey();
  await confirm(person);
  const options = await person.browser.post<CreationOptions>('/api/me/passkeys/options');
  expect(options.status).toBe(200);
  const added = await person.browser.post('/api/me/passkeys', {
    name,
    response: key.create(options.body, ORIGIN),
  });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  return key;
}

/** Signs out and back in with the password, up to the second factor. */
async function password(person: Person): Promise<{ passkey: boolean }> {
  await person.browser.post('/api/auth/logout');
  const first = await person.browser.post<{ next: string; passkey: boolean }>('/api/auth/login', {
    email: person.email,
    password: person.password,
  });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  return first.body;
}

async function signInOptions(person: Person) {
  return person.browser.post<RequestOptions & ErrorBody>('/api/auth/login/passkey');
}

const answer = (person: Person, passkey: unknown) =>
  person.browser.post<{ status: string } & ErrorBody>('/api/auth/login/verify', { passkey });

beforeAll(async () => {
  env = await createTestEnv();
  owner = await setUpOwner(env);
  bruno = await addPerson(env, owner, {
    email: 'bruno@exemplo.test',
    name: 'Bruno Lima',
    role: 'employee',
  });
});
afterAll(async () => {
  await env.close();
});

describe('adding a passkey', () => {
  it('needs a recent code, and the challenge it was given', async () => {
    await expireStepUp(env, owner);
    expect((await owner.browser.post('/api/me/passkeys/options')).status).toBe(403);
    const key = new SoftwarePasskey();
    await confirm(owner);
    const options = await owner.browser.post<CreationOptions>('/api/me/passkeys/options');
    // Answered for another challenge: refused, and the real one is spent.
    const forged = await owner.browser.post<ErrorBody>('/api/me/passkeys', {
      name: 'Notebook',
      response: key.create({ ...options.body, challenge: 'A'.repeat(43) }, ORIGIN),
    });
    expect(forged.status).toBe(400);
    const late = await owner.browser.post<ErrorBody>('/api/me/passkeys', {
      name: 'Notebook',
      response: key.create(options.body, ORIGIN),
    });
    expect(late.body.error.code).toBe('passkey_expired');
    // From another site: refused.
    const again = await owner.browser.post<CreationOptions>('/api/me/passkeys/options');
    const elsewhere = await owner.browser.post('/api/me/passkeys', {
      name: 'Notebook',
      response: key.create(again.body, 'https://imitacao.exemplo.test'),
    });
    expect(elsewhere.status).toBe(400);
  });

  it('keeps it for the person, on the record, and lists it', async () => {
    await addKey(owner, 'Celular da dona');
    const listed = await owner.browser.get<{ id: string; name: string }[]>('/api/me/passkeys');
    expect(listed.body.map((key) => key.name)).toEqual(['Celular da dona']);
    const record = await env.admin.query(
      `SELECT 1 FROM audit.log WHERE action = 'passkey.added' AND actor_user_id = $1`,
      [owner.id],
    );
    expect(record.rowCount).toBe(1);
    // Nobody else sees it.
    await signIn(env, bruno);
    const his = await bruno.browser.get<unknown[]>('/api/me/passkeys');
    expect(his.body).toEqual([]);
  });
});

describe('signing in with a passkey', () => {
  let key: SoftwarePasskey;
  beforeAll(async () => {
    await env.admin.query('DELETE FROM auth.passkeys');
    key = await addKey(owner);
  });

  it('stands in for the code after the right password, once', async () => {
    expect((await password(owner)).passkey).toBe(true);
    const options = await signInOptions(owner);
    expect(options.status, JSON.stringify(options.body)).toBe(200);
    expect(options.body.allowCredentials?.map((c) => c.id)).toEqual([key.idText]);
    const signed = key.get(options.body, ORIGIN);
    const done = await answer(owner, signed);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('authenticated');
    expect((await owner.browser.get('/api/me')).status).toBe(200);

    // The same answer, again: no.
    expect((await password(owner)).passkey).toBe(true);
    await signInOptions(owner);
    expect((await answer(owner, signed)).status).toBe(401);
  });

  it('refuses an answer for another sign-in, from another site, or of the wrong kind', async () => {
    await password(owner);
    const options = await signInOptions(owner);
    expect(
      (await answer(owner, key.get({ ...options.body, challenge: 'B'.repeat(43) }, ORIGIN))).status,
    ).toBe(401);
    // The challenge is spent by the try: asking again gives a new one.
    await password(owner);
    const fresh = await signInOptions(owner);
    expect((await answer(owner, key.get(fresh.body, 'https://imitacao.exemplo.test'))).status).toBe(
      401,
    );
    await password(owner);
    const third = await signInOptions(owner);
    expect(
      (await answer(owner, key.get(third.body, ORIGIN, { type: 'webauthn.create' }))).status,
    ).toBe(401);
  });

  it('spends the challenge on a refused answer: a good one after it is refused too', async () => {
    await env.admin.query('DELETE FROM auth.throttle');
    await password(owner);
    const options = await signInOptions(owner);
    expect(
      (await answer(owner, key.get(options.body, 'https://imitacao.exemplo.test'))).status,
    ).toBe(401);
    expect((await answer(owner, key.get(options.body, ORIGIN))).status).toBe(401);
  });

  it('refuses a copied key whose counter went back', async () => {
    await password(owner);
    const options = await signInOptions(owner);
    key.counter = 0;
    expect((await answer(owner, key.get(options.body, ORIGIN))).status).toBe(401);
    key.counter = 100;
  });

  it('refuses someone else’s passkey, and asks without one for whoever has none', async () => {
    // The refused answers above count as wrong second factors: start this one afresh.
    await env.admin.query('DELETE FROM auth.throttle');
    expect((await password(bruno)).passkey).toBe(false);
    expect((await signInOptions(bruno)).status).toBe(404);
    // With a passkey of his own, Bruno answers his sign-in with the owner's key: no.
    await signIn(env, bruno);
    await addKey(bruno, 'Celular do Bruno');
    expect((await password(bruno)).passkey).toBe(true);
    const his = await signInOptions(bruno);
    expect((await answer(bruno, key.get(his.body, ORIGIN))).status).toBe(401);
  });

  it('cannot be had without the password first', async () => {
    await owner.browser.post('/api/auth/logout');
    owner.browser.cookies.clear();
    expect((await signInOptions(owner)).status).toBe(401);
    // The device was forgotten too: sign back in with the code to go on.
    const back = await signIn(env, owner);
    expect(back.body.status).toBe('device_pending');
  });
});

describe('removing a passkey, and resetting access', () => {
  it('takes it away, with a recent code', async () => {
    await env.admin.query(`UPDATE auth.devices SET status = 'approved' WHERE user_id = $1`, [
      owner.id,
    ]);
    await signIn(env, owner);
    const listed = await owner.browser.get<{ id: string }[]>('/api/me/passkeys');
    const id = listed.body[0]?.id ?? '';
    await expireStepUp(env, owner);
    expect((await owner.browser.delete(`/api/me/passkeys/${id}`)).status).toBe(403);
    await confirm(owner);
    await signIn(env, bruno);
    expect((await bruno.browser.delete(`/api/me/passkeys/${id}`)).status).toBe(404);
    expect((await owner.browser.delete(`/api/me/passkeys/${id}`)).status).toBe(200);
    expect((await owner.browser.get<unknown[]>('/api/me/passkeys')).body).toEqual([]);
  });

  it('is gone with a reset of the person’s access', async () => {
    await signIn(env, bruno);
    await addKey(bruno);
    const reset = await owner.browser.post<{ token: string }>(`/api/users/${bruno.id}/invite`);
    expect(reset.status).toBe(200);
    const accepted = await bruno.browser.post('/api/auth/invite/accept', {
      token: reset.body.token,
      password: 'outra-frase-bem-comprida-92', // gitleaks:allow (senha fictícia de teste)
    });
    expect(accepted.status).toBe(200);
    const kept = await env.admin.query(`SELECT 1 FROM auth.passkeys WHERE user_id = $1`, [
      bruno.id,
    ]);
    expect(kept.rowCount).toBe(0);
  });
});

describe('the login service, if it were taken over (D98)', () => {
  const KEY = Buffer.alloc(77, 1);
  const credential = (n: number) => `credencial-forjada-${String(n).padStart(4, '0')}`;

  it('cannot put a passkey on anyone’s account, nor change or remove one', async () => {
    const auth = await connectAs(env, 'cerebro_auth');
    try {
      // The owner has a key, signed in a while ago: no code shown recently.
      await signIn(env, owner);
      await addKey(owner, 'Notebook');
      await expireStepUp(env, owner);
      const theirs = await env.admin.query<{ id: string }>(
        'SELECT id FROM auth.passkeys WHERE user_id = $1',
        [owner.id],
      );
      const id = theirs.rows[0]?.id ?? '';
      await auth.query('BEGIN');
      try {
        expect(
          await attempt(
            auth,
            `INSERT INTO auth.passkeys (id, user_id, public_key, name) VALUES ($1, $2, $3, 'x')`,
            [credential(1), owner.id, KEY],
          ),
        ).toMatchObject({ ok: false, code: 'CB001' });
        expect(
          await attempt(auth, 'UPDATE auth.passkeys SET public_key = $2 WHERE id = $1', [id, KEY]),
        ).toMatchObject({ ok: false, code: 'CB001' });
        expect(
          await attempt(
            auth,
            'UPDATE auth.passkeys SET counter = 0 WHERE id = $1 AND counter > 0',
            [id],
          ),
        ).toMatchObject({ ok: true });
        expect(await attempt(auth, 'DELETE FROM auth.passkeys WHERE id = $1', [id])).toMatchObject({
          ok: false,
          code: 'CB001',
        });
        // A challenge for his session, made up: refused without a recent code.
        const session = await env.admin.query<{ id: string }>(
          'SELECT id FROM auth.sessions WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1',
          [owner.id],
        );
        expect(
          await attempt(
            auth,
            `INSERT INTO auth.passkey_registrations (session_id, challenge, expires_at)
             VALUES ($1, $2, now() + interval '1 minute')
             ON CONFLICT (session_id) DO UPDATE SET challenge = EXCLUDED.challenge,
               expires_at = EXCLUDED.expires_at, consumed_at = NULL`,
            [session.rows[0]?.id, 'a'.repeat(43)],
          ),
        ).toMatchObject({ ok: false, code: 'CB001' });
      } finally {
        await auth.query('ROLLBACK');
      }
    } finally {
      await auth.end();
    }
  });

  it('moves a counter only forward', async () => {
    const auth = await connectAs(env, 'cerebro_auth');
    try {
      await env.admin.query('UPDATE auth.passkeys SET counter = 5 WHERE user_id = $1', [owner.id]);
      await auth.query('BEGIN');
      try {
        expect(
          await attempt(auth, 'UPDATE auth.passkeys SET counter = 4 WHERE user_id = $1', [
            owner.id,
          ]),
        ).toMatchObject({ ok: false, code: 'CB001' });
        expect(
          await attempt(
            auth,
            'UPDATE auth.passkeys SET counter = 6, last_used_at = now() WHERE user_id = $1',
            [owner.id],
          ),
        ).toMatchObject({ ok: true });
      } finally {
        await auth.query('ROLLBACK');
      }
    } finally {
      await auth.end();
    }
  });
});
