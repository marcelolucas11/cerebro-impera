import { createHash } from 'node:crypto';
import type { FieldConfig, FieldKind, StageDraft, StageKind } from '@cerebro/shared';
import { discard, readJson, type Http, type HttpResponse } from './http.js';

/*
 * The Cérebro, as the importer sees it: the same API the page uses, signed in
 * as an owner with the password and a code, from a device that someone
 * approved. Everything it creates goes through the same checks and the same
 * audit as a person doing it by hand.
 */

const SESSION = '__Host-cerebro_session';
const DEVICE = '__Host-cerebro_device';

export class CerebroError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly path: string,
  ) {
    super(`o Cérebro respondeu ${String(status)} (${code}) em ${path}`);
  }
}

export interface Credentials {
  email: string;
  password: string;
  /** Asked only when the password is right, so the code is fresh. */
  code: () => Promise<string>;
}

export type SignIn = 'signed_in' | 'device_pending';

interface Puzzle {
  salt: string;
  expires: number;
  bits: number;
  signature: string;
}

function zeroBits(digest: Buffer): number {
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

/** The small proof of work the sign-in asks for after a few failures (D91). */
export function solvePuzzle(puzzle: Puzzle): Puzzle & { nonce: string } {
  for (let n = 0; n < 1e9; n += 1) {
    const digest = createHash('sha256')
      .update(`${puzzle.salt}.${String(n)}`)
      .digest();
    if (zeroBits(digest) >= puzzle.bits) return { ...puzzle, nonce: String(n) };
  }
  throw new Error('no proof found');
}

export interface Stage {
  id: string;
  name: string;
  kind: StageKind;
}
export interface Field {
  id: string;
  name: string;
  kind: FieldKind;
  config: FieldConfig;
}
export interface Person {
  id: string;
  email: string;
  status: string;
}

export class Cerebro {
  readonly #http: Http;
  readonly #base: string;
  readonly #origin: string;
  readonly #cookies = new Map<string, string>();
  /** Requests made, for the report. */
  requests = 0;

  constructor(options: { http: Http; base: string; origin: string; device?: string | undefined }) {
    this.#http = options.http;
    this.#base = options.base.replace(/\/+$/, '');
    this.#origin = options.origin;
    if (options.device !== undefined) this.#cookies.set(DEVICE, options.device);
  }

  /** The device cookie, to keep for the next run (its approval stays with it). */
  get device(): string | undefined {
    return this.#cookies.get(DEVICE);
  }

  async #send(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (method !== 'GET') headers.origin = this.#origin;
    if (this.#cookies.size > 0) {
      headers.cookie = [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    let payload: Buffer | string | undefined;
    if (Buffer.isBuffer(body)) {
      headers['content-type'] = 'application/octet-stream';
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    this.requests += 1;
    const response = await this.#http({
      method,
      url: `${this.#base}${path}`,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    for (const line of response.setCookies) {
      const [pair = '', ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const gone = attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute));
      if (value === '' || gone) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
    return response;
  }

  async #call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.#send(method, path, body);
    if (response.status >= 200 && response.status < 300) return (await readJson(response)) as T;
    let code = 'unknown';
    try {
      const answer = (await readJson(response)) as { error?: { code?: string } } | null;
      code = answer?.error?.code ?? code;
    } catch {
      await discard(response).catch(() => undefined);
    }
    throw new CerebroError(response.status, code, path.split('?')[0] ?? path);
  }

  /** Signs in like the page does. A new device waits for someone to approve it. */
  async signIn(credentials: Credentials): Promise<SignIn> {
    const body: Record<string, unknown> = {
      email: credentials.email,
      password: credentials.password,
    };
    let first: { next?: string };
    try {
      first = await this.#call('POST', '/api/auth/login', body);
    } catch (error) {
      if (!(error instanceof CerebroError) || error.code !== 'proof_required') throw error;
      const puzzle = await this.#call<Puzzle>('GET', '/api/auth/proof');
      first = await this.#call('POST', '/api/auth/login', { ...body, proof: solvePuzzle(puzzle) });
    }
    if (first.next !== 'totp') {
      throw new Error('esta conta ainda não ligou o autenticador; entre pela página primeiro');
    }
    const answer = await this.#call<{ status: string }>('POST', '/api/auth/login/verify', {
      code: await credentials.code(),
    });
    if (answer.status === 'device_pending') return 'device_pending';
    const me = await this.#call<{ user: { role: string } }>('GET', '/api/me');
    if (me.user.role !== 'owner') {
      await this.signOut();
      throw new Error('só um Dono importa do ClickUp');
    }
    return 'signed_in';
  }

  async signOut(): Promise<void> {
    if (!this.#cookies.has(SESSION)) return;
    await this.#call('POST', '/api/auth/logout', {}).catch(() => undefined);
    this.#cookies.delete(SESSION);
  }

  people(): Promise<Person[]> {
    return this.#call('GET', '/api/users');
  }

  createSpace(name: string): Promise<{ id: string }> {
    return this.#call('POST', '/api/spaces', { name });
  }

  createFolder(spaceId: string, name: string): Promise<{ id: string }> {
    return this.#call('POST', '/api/folders', { spaceId, name });
  }

  createList(
    spaceId: string,
    folderId: string | null,
    name: string,
    stages: StageDraft[],
  ): Promise<{ id: string }> {
    return this.#call('POST', '/api/lists', { spaceId, folderId, name, stages });
  }

  stages(listId: string): Promise<Stage[]> {
    return this.#call('GET', `/api/lists/${listId}/stages`);
  }

  fields(listId: string): Promise<Field[]> {
    return this.#call('GET', `/api/lists/${listId}/fields`);
  }

  createField(
    listId: string,
    name: string,
    kind: FieldKind,
    config: object | undefined,
  ): Promise<Field> {
    return this.#call('POST', `/api/lists/${listId}/fields`, {
      name,
      kind,
      ...(config === undefined ? {} : { config }),
    });
  }

  items(listId: string): Promise<unknown[]> {
    return this.#call('GET', `/api/lists/${listId}/items`);
  }

  createItem(
    listId: string,
    body: {
      title: string;
      description?: string;
      stageId: string;
      parentId?: string;
    },
  ): Promise<{ id: string }> {
    return this.#call('POST', `/api/lists/${listId}/items`, body);
  }

  updateItem(itemId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.#call('PATCH', `/api/items/${itemId}`, body);
  }

  setAssignees(itemId: string, userIds: string[]): Promise<unknown> {
    return this.#call('PUT', `/api/items/${itemId}/assignees`, { userIds });
  }

  addCheck(itemId: string, text: string): Promise<{ id: string }> {
    return this.#call('POST', `/api/items/${itemId}/checklist`, { text });
  }

  checkDone(checkId: string): Promise<unknown> {
    return this.#call('PATCH', `/api/checklist/${checkId}`, { done: true });
  }

  addComment(itemId: string, body: string): Promise<{ id: string }> {
    return this.#call('POST', `/api/items/${itemId}/comments`, { body });
  }

  /**
   * Sends one file in parts as they arrive, without holding it whole. The
   * content must be exactly `size` bytes, or the upload is cancelled.
   */
  async upload(
    itemId: string,
    file: { name: string; size: number; type: string },
    content: AsyncIterable<Uint8Array>,
  ): Promise<{ id: string }> {
    const started = await this.#call<{ id: string; partSize: number; parts: number }>(
      'POST',
      `/api/items/${itemId}/attachments`,
      file,
    );
    try {
      let part = 0;
      let buffered: Buffer[] = [];
      let length = 0;
      let total = 0;
      const flush = async (): Promise<void> => {
        const bytes = Buffer.concat(buffered, length);
        await this.#call('PUT', `/api/uploads/${started.id}/parts/${String(part)}`, bytes);
        part += 1;
        buffered = [];
        length = 0;
      };
      for await (const chunk of content) {
        let rest = Buffer.from(chunk);
        total += rest.length;
        if (total > file.size) throw new Error('o arquivo veio maior do que o ClickUp disse');
        while (rest.length > 0) {
          const room = started.partSize - length;
          buffered.push(rest.subarray(0, room));
          length += Math.min(room, rest.length);
          rest = rest.subarray(room);
          if (length === started.partSize) await flush();
        }
      }
      if (total !== file.size) throw new Error('o arquivo veio menor do que o ClickUp disse');
      if (length > 0) await flush();
      const finished = await this.#call<{ id: string }>(
        'POST',
        `/api/uploads/${started.id}/finish`,
        {},
      );
      return finished;
    } catch (error) {
      await this.#call('DELETE', `/api/uploads/${started.id}`).catch(() => undefined);
      throw error;
    }
  }
}
