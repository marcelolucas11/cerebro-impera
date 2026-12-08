import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  verify,
  type ECDH,
} from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isPushEndpoint, sendPushes, type PushRequest } from '../src/modules/push.js';
import { createTestEnv, signIn, type Person, type TestEnv } from './support/env.js';
import { attempt, bind, buildScenario, connectAs, type Scenario } from './support/scenario.js';

/*
 * Notices on the phone (D93): sealed for the one browser, signed by the
 * installation, sent once, only to whoever still sees the item, only of the
 * kinds the person chose, and only to the push services of the browsers.
 */

let env: TestEnv;
let s: Scenario;
let app: pg.Client;

/** A browser that subscribed: its keys, and what it would read. */
class Phone {
  readonly ecdh: ECDH = createECDH('prime256v1');
  readonly auth = Buffer.alloc(16, 7);
  constructor(readonly endpoint: string) {
    this.ecdh.generateKeys();
  }
  get subscription() {
    return {
      endpoint: this.endpoint,
      expirationTime: null,
      keys: {
        p256dh: this.ecdh.getPublicKey().toString('base64url'),
        auth: this.auth.toString('base64url'),
      },
    };
  }
  /** RFC 8291, the other way: what the browser makes of the body. */
  open(body: Buffer): { title: string; body: string; url: string } {
    const salt = body.subarray(0, 16);
    const idLength = body.readUInt8(20);
    const serverKey = body.subarray(21, 21 + idLength);
    const sealed = body.subarray(21 + idLength);
    const expand = (key: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer => {
      const prk = createHmac('sha256', key).update(ikm).digest();
      return createHmac('sha256', prk)
        .update(Buffer.concat([info, Buffer.from([1])]))
        .digest()
        .subarray(0, length);
    };
    const shared = this.ecdh.computeSecret(serverKey);
    const ikm = expand(
      this.auth,
      shared,
      Buffer.concat([Buffer.from('WebPush: info\0'), this.ecdh.getPublicKey(), serverKey]),
      32,
    );
    const key = expand(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = expand(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const decipher = createDecipheriv('aes-128-gcm', key, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - 16)),
      decipher.final(),
    ]);
    expect(plain[plain.length - 1]).toBe(2);
    return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8')) as {
      title: string;
      body: string;
      url: string;
    };
  }
}

let sent: PushRequest[] = [];
let answer = 201;
const send = () =>
  sendPushes(env.sender.pool, {
    vault: env.sender.vault,
    origin: 'https://cerebro.exemplo.test',
    now: Date.now(),
    transport: (request) => {
      sent.push(request);
      return Promise.resolve(answer);
    },
  });

async function notify(
  person: Person,
  item: string,
  kind = 'assigned',
  minutesAgo = 0,
): Promise<void> {
  await env.admin.query(
    `INSERT INTO app.notifications (user_id, kind, item_id, created_at)
     VALUES ($1, $2, $3, now() - make_interval(mins => $4))`,
    [person.id, kind, item, minutesAgo],
  );
}

beforeAll(async () => {
  env = await createTestEnv();
  s = await buildScenario(env);
  app = await connectAs(env, 'cerebro_app');
});
afterAll(async () => {
  await app.end();
  await env.close();
});
beforeEach(async () => {
  sent = [];
  answer = 201;
  await env.admin.query('UPDATE app.notifications SET pushed_at = now() WHERE pushed_at IS NULL');
});

describe('turning notices on', () => {
  it('takes only the push services of the browsers', async () => {
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
    expect(isPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=x')).toBe(true);
    for (const endpoint of [
      'https://fcm.googleapis.com.evil.test/x',
      'https://evilfcm.googleapis.com.test/x',
      'https://notpush.apple.com/x',
      'https://xnotify.windows.com/x',
      'http://fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://127.0.0.1/x',
      'https://db:5432/x',
    ]) {
      expect(isPushEndpoint(endpoint), endpoint).toBe(false);
    }
    const phone = new Phone('https://interno.exemplo.test/x');
    const refused = await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
    expect(refused.status).toBe(400);
  });

  it('keeps each device for its person, who alone sees it', async () => {
    const phone = new Phone('https://fcm.googleapis.com/fcm/send/ana-celular');
    expect(
      (await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription)).status,
    ).toBe(200);
    const hers = await s.ana.browser.get<{
      publicKey: string;
      endpoints: string[];
      kinds: string[];
    }>('/api/me/push');
    expect(hers.body.endpoints).toEqual([phone.endpoint]);
    expect(hers.body.kinds).toContain('assigned');
    expect(Buffer.from(hers.body.publicKey, 'base64url')).toHaveLength(65);
    const his = await s.bruno.browser.get<{ endpoints: string[] }>('/api/me/push');
    expect(his.body.endpoints).toEqual([]);
    expect(await bind(app, s.bruno)).toBe(true);
    try {
      expect(await attempt(app, 'SELECT endpoint FROM app.push_subscriptions')).toMatchObject({
        rowCount: 0,
      });
      const forged = await attempt(
        app,
        `INSERT INTO app.push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)`,
        [
          s.ana.id,
          'https://fcm.googleapis.com/x',
          phone.subscription.keys.p256dh,
          phone.subscription.keys.auth,
        ],
      );
      expect(forged.ok).toBe(false);
      // Only the sender takes what goes out (D96): the API's role cannot even call it.
      expect(await attempt(app, 'SELECT * FROM app.take_pushes(10)')).toMatchObject({
        ok: false,
        code: '42501',
      });
    } finally {
      await app.query('ROLLBACK');
    }
  });
});

describe('a notice going out', () => {
  let phone: Phone;
  beforeAll(async () => {
    await env.admin.query('DELETE FROM app.push_subscriptions');
    phone = new Phone('https://fcm.googleapis.com/fcm/send/ana');
    await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
  });

  it('is sealed for her browser, signed by the installation, and sent once', async () => {
    await notify(s.ana, s.itemAna);
    expect(await send()).toBe(1);
    expect(sent).toHaveLength(1);
    const request = sent[0];
    if (request === undefined) throw new Error('nothing sent');
    expect(request.endpoint).toBe(phone.endpoint);
    expect(request.headers['content-encoding']).toBe('aes128gcm');
    const message = phone.open(request.body);
    expect(message.title).toBe('Um item passou para você');
    expect(message.url).toBe('/avisos');
    const title = await env.admin.query<{ title: string }>(
      'SELECT title FROM app.items WHERE id = $1',
      [s.itemAna],
    );
    expect(message.body).toBe(title.rows[0]?.title);
    // Signed for that push service, with the key the browser subscribed with.
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(
      request.headers.authorization ?? '',
    );
    if (!match) throw new Error('no vapid header');
    const [, head, claims, signature, key] = match;
    const settings = await s.ana.browser.get<{ publicKey: string }>('/api/me/push');
    expect(key).toBe(settings.body.publicKey);
    expect(JSON.parse(Buffer.from(claims ?? '', 'base64url').toString())).toMatchObject({
      aud: 'https://fcm.googleapis.com',
      sub: 'https://cerebro.exemplo.test',
    });
    const point = Buffer.from(key ?? '', 'base64url');
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${head ?? ''}.${claims ?? ''}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature ?? '', 'base64url'),
      ),
    ).toBe(true);
    // Once.
    sent = [];
    expect(await send()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('goes without a title for an item of a sensitive list', async () => {
    const owners = new Phone('https://updates.push.services.mozilla.com/wpush/v2/dona');
    await s.owner.browser.post('/api/me/push/subscriptions', owners.subscription);
    await notify(s.owner, s.itemMoney);
    await send();
    const request = sent.find((one) => one.endpoint === owners.endpoint);
    if (request === undefined) throw new Error('nothing sent');
    expect(owners.open(request.body).body).toBe('Abra o aplicativo para ver.');
  });

  it('only of the kinds she chose, only of the last hour, only while she sees the item', async () => {
    expect((await s.ana.browser.put('/api/me/push/kinds', { kinds: ['mentioned'] })).status).toBe(
      200,
    );
    await notify(s.ana, s.itemAna, 'assigned');
    await send();
    expect(sent).toEqual([]);
    await s.ana.browser.put('/api/me/push/kinds', { kinds: ['mentioned', 'assigned'] });
    // An hour old: too late to be of use.
    await env.admin.query('UPDATE app.notifications SET pushed_at = now() WHERE pushed_at IS NULL');
    await notify(s.ana, s.itemAna, 'assigned', 61);
    await send();
    expect(sent).toEqual([]);
    // Someone else's item: never.
    await notify(s.ana, s.itemBruno);
    await send();
    expect(sent).toEqual([]);
  });

  it('stops for a device the push service says is gone, and after five failures', async () => {
    answer = 410;
    await notify(s.ana, s.itemAna);
    await send();
    const left = await env.admin.query('SELECT 1 FROM app.push_subscriptions WHERE endpoint = $1', [
      phone.endpoint,
    ]);
    expect(left.rowCount).toBe(0);

    await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
    answer = 500;
    for (let round = 0; round < 5; round += 1) {
      await notify(s.ana, s.itemAna);
      await send();
    }
    const gone = await env.admin.query('SELECT 1 FROM app.push_subscriptions WHERE endpoint = $1', [
      phone.endpoint,
    ]);
    expect(gone.rowCount).toBe(0);
  });

  it('stops when she turns them off', async () => {
    await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
    expect(
      (await s.ana.browser.delete('/api/me/push/subscriptions', { endpoint: phone.endpoint }))
        .status,
    ).toBe(200);
    await notify(s.ana, s.itemAna);
    await send();
    expect(sent).toEqual([]);
  });
});

describe('a device that stops being hers (D98)', () => {
  const count = async (endpoint: string) =>
    Number(
      (
        await env.admin.query<{ n: string }>(
          'SELECT count(*) AS n FROM app.push_subscriptions WHERE endpoint = $1',
          [endpoint],
        )
      ).rows[0]?.n,
    );

  it('gets nothing more once she signs out there', async () => {
    const phone = new Phone('https://fcm.googleapis.com/fcm/send/computador-da-sala');
    expect(
      (await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription)).status,
    ).toBe(200);
    expect(await count(phone.endpoint)).toBe(1);
    await s.ana.browser.post('/api/auth/logout');
    expect(await count(phone.endpoint)).toBe(0);
    await notify(s.ana, s.itemAna);
    await send();
    expect(sent).toEqual([]);
    await signIn(env, s.ana);
  });

  it('passes to whoever turns them on next in the same browser', async () => {
    const browser = new Phone('https://fcm.googleapis.com/fcm/send/navegador-dividido');
    expect(
      (await s.ana.browser.post('/api/me/push/subscriptions', browser.subscription)).status,
    ).toBe(200);
    // Her session ran out there without signing out; then Bruno turns notices on in it.
    expect(
      (await s.bruno.browser.post('/api/me/push/subscriptions', browser.subscription)).status,
    ).toBe(200);
    const owner = await env.admin.query<{ user_id: string }>(
      'SELECT user_id FROM app.push_subscriptions WHERE endpoint = $1',
      [browser.endpoint],
    );
    expect(owner.rows.map((row) => row.user_id)).toEqual([s.bruno.id]);
    await notify(s.ana, s.itemAna);
    await send();
    expect(sent).toEqual([]);
  });

  it('gets nothing more once the device is revoked or her sessions are ended', async () => {
    const phone = new Phone('https://fcm.googleapis.com/fcm/send/celular-perdido');
    await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
    await s.owner.browser.post(`/api/users/${s.ana.id}/revoke-sessions`);
    expect(await count(phone.endpoint)).toBe(0);
    await signIn(env, s.ana);
    await s.ana.browser.post('/api/me/push/subscriptions', phone.subscription);
    expect(await count(phone.endpoint)).toBe(1);
    // A device no longer approved, even with its session still on the record.
    await env.admin.query(
      `UPDATE auth.devices SET status = 'revoked' WHERE id = (
         SELECT device_id FROM app.push_subscriptions WHERE endpoint = $1)`,
      [phone.endpoint],
    );
    expect(await count(phone.endpoint)).toBe(0);
  });

  it('cannot be named by hand: only this session’s device', async () => {
    expect(await bind(app, s.bruno)).toBe(true);
    try {
      expect(
        await attempt(
          app,
          `INSERT INTO app.push_subscriptions (user_id, device_id, endpoint, p256dh, auth)
           SELECT $1, d.id, 'https://fcm.googleapis.com/x', 'a', 'b' FROM auth.devices d LIMIT 1`,
          [s.bruno.id],
        ),
      ).toMatchObject({ ok: false, code: '42501' });
    } finally {
      await app.query('ROLLBACK');
    }
  });
});
