/*
 * The one way the importer talks over HTTP, to ClickUp and to the Cérebro API.
 * Behind a function so the tests can answer for both without a network.
 */

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: Buffer | string;
}

export interface HttpResponse {
  status: number;
  header(name: string): string | null;
  setCookies: string[];
  /** The body as it arrives, so a large download never sits whole in memory. */
  body: AsyncIterable<Uint8Array>;
}

export type Http = (request: HttpRequest) => Promise<HttpResponse>;

/** No answer in this long, and the request is given up (and, where it is safe, tried again). */
const TIMEOUT_MS = 120_000;

export const fetchHttp: Http = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    // A redirect is answered, never followed: nothing goes somewhere it was not sent.
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const stream = response.body;
  return {
    status: response.status,
    header: (name) => response.headers.get(name),
    setCookies: response.headers.getSetCookie(),
    body: stream ?? (async function* () {})(),
  };
};

/** Reads a whole body, refusing one longer than `limit` bytes. */
export async function readBody(response: HttpResponse, limit = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('answer too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function readJson(response: HttpResponse): Promise<unknown> {
  const text = (await readBody(response)).toString('utf8');
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`answer is not JSON (HTTP ${String(response.status)})`);
  }
}

/** Drains a body nobody needs, so the connection can be reused. */
export async function discard(response: HttpResponse): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- only read to the end
  for await (const _chunk of response.body);
}
