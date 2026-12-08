import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import type { Vault } from '../crypto/vault.js';
import type pg from 'pg';
import type { Actor } from '../actor.js';
import { inTransaction, one, rows, run, sql, type Tx } from '../db.js';
import { badRequest } from '../http/errors.js';

/*
 * Notices on the phone, by Web Push (D93). The content is sealed for the one browser
 * that asked for it (RFC 8291): the push service carries it and cannot read it. The
 * installation signs each request with its own key (VAPID, RFC 8292), derived from
 * the instance key, so there is no new secret to keep. Only the big browsers' push
 * services are ever called: an address someone typed in never makes the server call it.
 */

/** Hosts of the push services of the browsers people use (Chrome, Firefox, Safari, Edge). */
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

export function isPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
    return false;
  }
  return PUSH_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

/** P-256's order: a private key is a number from 1 below it. */
const ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

export interface VapidKeys {
  /** The uncompressed public point, base64url: the browser subscribes with it. */
  publicKey: string;
  privateKey: KeyObject;
}

/** The installation's push key, always the same for the same instance key. */
export function vapidKeys(vault: Vault): VapidKeys {
  for (let round = 0; ; round += 1) {
    const candidate = vault.mac('push', 'vapid', String(round));
    const value = BigInt(`0x${candidate.toString('hex')}`);
    if (value === 0n || value >= ORDER) continue;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(candidate);
    const point = ecdh.getPublicKey();
    const privateKey = createPrivateKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        d: candidate.toString('base64url'),
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    return { publicKey: point.toString('base64url'), privateKey };
  }
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  return createHmac('sha256', prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest()
    .subarray(0, length);
}

/** RFC 8291: the message sealed for one browser, as the request body (aes128gcm). */
export function seal(
  payload: Buffer,
  browserKey: string,
  authSecret: string,
  salt = randomBytes(16),
): Buffer {
  const uaPublic = Buffer.from(browserKey, 'base64url');
  const ephemeral = createECDH('prime256v1');
  ephemeral.generateKeys();
  const asPublic = ephemeral.getPublicKey();
  const shared = ephemeral.computeSecret(uaPublic);
  const ikm = hkdf(
    Buffer.from(authSecret, 'base64url'),
    shared,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]),
    32,
  );
  const key = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  // One record: the content, then the delimiter of the last one.
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, sealed]);
}

/** RFC 8292: who is sending, signed with the installation's key, for that push service. */
export function vapidHeader(
  keys: VapidKeys,
  endpoint: string,
  subject: string,
  now: number,
): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: subject,
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: keys.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${unsigned}.${signature}, k=${keys.publicKey}`;
}

export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** Sends one request to a push service; answers its status, or 0 when it could not be reached. */
export type PushTransport = (request: PushRequest) => Promise<number>;

export const httpTransport: PushTransport = async (request) => {
  try {
    const response = await fetch(request.endpoint, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.status;
  } catch {
    return 0;
  }
};

const TEXTS: Record<string, string> = {
  mentioned: 'Você foi mencionado',
  assigned: 'Um item passou para você',
  commented: 'Novo comentário',
  due_today: 'Vence hoje',
  overdue: 'Está atrasado',
  automation: 'Uma regra avisou você',
};

interface Due {
  notification_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  kind: string;
  item_id: string;
  list_id: string;
  title: string | null;
}

/**
 * Sends what is due to go out; answers how many requests went through. What is due is taken
 * (and marked as gone) in one short transaction; each request then goes out with no
 * transaction open, and what the push service answered is written down after.
 */
export async function sendPushes(
  pool: pg.Pool,
  options: { vault: Vault; origin: string; now: number; transport: PushTransport },
): Promise<number> {
  const due = await inTransaction(pool, (tx) =>
    rows<Due>(tx, sql`SELECT * FROM app.take_pushes(200)`),
  );
  if (due.length === 0) return 0;
  const keys = vapidKeys(options.vault);
  let delivered = 0;
  for (const row of due) {
    let status = 0;
    if (isPushEndpoint(row.endpoint)) {
      const message = {
        title: TEXTS[row.kind] ?? 'Novo aviso',
        // An item of a sensitive list goes out with no title: only that there is something.
        body: row.title ?? 'Abra o aplicativo para ver.',
        url: '/avisos',
      };
      status = await options.transport({
        endpoint: row.endpoint,
        headers: {
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: '86400',
          urgency: 'normal',
          authorization: vapidHeader(keys, row.endpoint, options.origin, options.now),
        },
        body: seal(Buffer.from(JSON.stringify(message)), row.p256dh, row.auth),
      });
    }
    const ok = status >= 200 && status < 300;
    if (ok) delivered += 1;
    const gone = status === 404 || status === 410 || !isPushEndpoint(row.endpoint);
    await inTransaction(pool, (tx) =>
      run(tx, sql`SELECT app.push_answered(${row.endpoint}, ${ok}, ${gone})`),
    );
  }
  return delivered;
}

// ---- What each person turns on and chooses -------------------------------------

export const PUSH_KINDS = [
  'mentioned',
  'assigned',
  'commented',
  'due_today',
  'overdue',
  'automation',
] as const;

export interface PushSettings {
  /** The installation's public key: the browser subscribes with it. */
  publicKey: string;
  kinds: string[];
  /** Devices with notices on, by the address they are reached at. */
  endpoints: string[];
}

export async function pushSettings(tx: Tx, vault: Vault): Promise<PushSettings> {
  const kinds = await one<{ kinds: string[] }>(tx, sql`SELECT kinds FROM app.push_preferences`);
  const devices = await rows<{ endpoint: string }>(
    tx,
    sql`SELECT endpoint FROM app.push_subscriptions ORDER BY created_at`,
  );
  return {
    publicKey: vapidKeys(vault).publicKey,
    kinds: kinds?.kinds ?? [...PUSH_KINDS],
    endpoints: devices.map((device) => device.endpoint),
  };
}

export async function subscribe(
  tx: Tx,
  actor: Actor,
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
): Promise<void> {
  if (!isPushEndpoint(subscription.endpoint)) throw badRequest('not_a_push_service');
  // The same browser subscribing again replaces what it had.
  await run(tx, sql`DELETE FROM app.push_subscriptions WHERE endpoint = ${subscription.endpoint}`);
  await run(
    tx,
    sql`INSERT INTO app.push_subscriptions (user_id, endpoint, p256dh, auth)
        VALUES (${actor.userId}, ${subscription.endpoint}, ${subscription.keys.p256dh},
                ${subscription.keys.auth})`,
  );
}

export async function unsubscribe(tx: Tx, endpoint: string): Promise<void> {
  await run(tx, sql`DELETE FROM app.push_subscriptions WHERE endpoint = ${endpoint}`);
}

export async function setPushKinds(tx: Tx, actor: Actor, kinds: string[]): Promise<void> {
  await run(
    tx,
    sql`INSERT INTO app.push_preferences (user_id, kinds) VALUES (${actor.userId}, ${kinds})
        ON CONFLICT (user_id) DO UPDATE SET kinds = EXCLUDED.kinds`,
  );
}
