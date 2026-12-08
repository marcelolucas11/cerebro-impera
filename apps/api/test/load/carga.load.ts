import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addPerson,
  createTestEnv,
  ORIGIN,
  setUpOwner,
  signIn,
  type Person,
  type TestEnv,
} from '../support/env.js';

/*
 * The load test (Fase 11): the team the plan aims at (20 people, a year from now),
 * all working at once over real HTTP against a real PostgreSQL, for a while. Each
 * person reads the structure, the list, their home page and notices, and now and
 * then adds an item, changes one or comments, with a short pause between steps (a
 * busy person clicks every second or two; here it is four times a second). It
 * fails if anything breaks (any 5xx) or if the slowest 5% of reads or writes take
 * longer than the limits below.
 */

const PEOPLE = Number(process.env.CEREBRO_LOAD_PEOPLE ?? 20);
const SECONDS = Number(process.env.CEREBRO_LOAD_SECONDS ?? 60);
const PAUSE_MS = 250;
const LIMITS = { readP95: 300, writeP95: 500 };

interface Sample {
  kind: 'read' | 'write';
  name: string;
  ms: number;
  status: number;
}

let env: TestEnv;
let base: string;
let listId: string;
const people: Person[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  const owner = await setUpOwner(env);
  const space = await owner.browser.post<{ id: string }>('/api/spaces', { name: 'Operação' });
  const list = await owner.browser.post<{ id: string }>('/api/lists', {
    spaceId: space.body.id,
    name: 'Tarefas',
  });
  listId = list.body.id;
  people.push(owner);
  for (let n = 1; n < PEOPLE; n += 1) {
    const person = await addPerson(env, owner, {
      email: `pessoa${String(n)}@exemplo.test`,
      name: `Pessoa ${String(n)}`,
      role: n % 5 === 0 ? 'manager' : 'employee',
    });
    await owner.browser.put('/api/grants', {
      userId: person.id,
      scopeType: 'list',
      scopeId: listId,
      level: 'edit',
    });
    await signIn(env, person);
    people.push(person);
  }
  // A list with some history already, as after a few months of use.
  for (let n = 0; n < 300; n += 1) {
    await owner.browser.post(`/api/lists/${listId}/items`, { title: `Item antigo ${String(n)}` });
  }
  await env.app.listen({ host: '127.0.0.1', port: 0 });
  const address = env.app.server.address();
  if (address === null || typeof address === 'string') throw new Error('not listening');
  base = `http://127.0.0.1:${String(address.port)}`;
}, 600_000);

afterAll(async () => {
  await env.close();
});

async function call(
  person: Person,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<{ status: number; ms: number; json: unknown }> {
  const cookie = [...person.browser.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  const started = performance.now();
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      cookie,
      'user-agent': person.browser.userAgent,
      accept: 'application/json',
      ...(method === 'GET' ? {} : { origin: ORIGIN, 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const ms = performance.now() - started;
  return {
    status: response.status,
    ms,
    json: text === '' ? undefined : (JSON.parse(text) as unknown),
  };
}

const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};

it(`${String(PEOPLE)} people working at once for ${String(SECONDS)} s`, async () => {
  const samples: Sample[] = [];
  const until = performance.now() + SECONDS * 1000;
  const mine = new Map<string, string[]>();

  const work = async (person: Person, n: number): Promise<void> => {
    let step = 0;
    while (performance.now() < until) {
      step += 1;
      const roll = (step * 7 + n * 13) % 20;
      let name: string;
      let kind: Sample['kind'] = 'read';
      let result: { status: number; ms: number; json: unknown };
      if (roll < 4) {
        name = 'estrutura';
        result = await call(person, 'GET', '/api/tree');
      } else if (roll < 9) {
        name = 'lista';
        result = await call(person, 'GET', `/api/lists/${listId}/items`);
      } else if (roll < 12) {
        name = 'início';
        result = await call(person, 'GET', '/api/home');
      } else if (roll < 14) {
        name = 'avisos';
        result = await call(person, 'GET', '/api/notifications/unread');
      } else if (roll < 16 || (mine.get(person.id) ?? []).length === 0) {
        name = 'criar item';
        kind = 'write';
        result = await call(person, 'POST', `/api/lists/${listId}/items`, {
          title: `Tarefa de ${person.email} ${String(step)}`,
        });
        const id = (result.json as { id?: string } | undefined)?.id;
        if (id !== undefined) mine.set(person.id, [...(mine.get(person.id) ?? []), id]);
      } else if (roll < 18) {
        name = 'mudar item';
        kind = 'write';
        const items = mine.get(person.id) ?? [];
        result = await call(person, 'PATCH', `/api/items/${items[step % items.length] ?? ''}`, {
          title: `Tarefa revista ${String(step)}`,
        });
      } else {
        name = 'comentar';
        kind = 'write';
        const items = mine.get(person.id) ?? [];
        result = await call(
          person,
          'POST',
          `/api/items/${items[step % items.length] ?? ''}/comments`,
          {
            body: `Andamento ${String(step)}`,
          },
        );
      }
      samples.push({ kind, name, ms: result.ms, status: result.status });
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  };

  const started = performance.now();
  await Promise.all(people.map((person, n) => work(person, n)));
  const seconds = (performance.now() - started) / 1000;

  const byName = new Map<string, Sample[]>();
  for (const sample of samples)
    byName.set(sample.name, [...(byName.get(sample.name) ?? []), sample]);
  const table = [...byName].map(([name, list]) => ({
    passo: name,
    pedidos: list.length,
    p50: Math.round(
      percentile(
        list.map((s) => s.ms),
        50,
      ),
    ),
    p95: Math.round(
      percentile(
        list.map((s) => s.ms),
        95,
      ),
    ),
    p99: Math.round(
      percentile(
        list.map((s) => s.ms),
        99,
      ),
    ),
    erros: list.filter((s) => s.status >= 400).length,
  }));
  // The numbers are the point of this test: they go to the output.
  // eslint-disable-next-line no-console
  console.table(table);
  const reads = samples.filter((s) => s.kind === 'read').map((s) => s.ms);
  const writes = samples.filter((s) => s.kind === 'write').map((s) => s.ms);
  const summary = {
    pessoas: PEOPLE,
    segundos: Math.round(seconds),
    pedidos: samples.length,
    porSegundo: Math.round(samples.length / seconds),
    leituraP95: Math.round(percentile(reads, 95)),
    escritaP95: Math.round(percentile(writes, 95)),
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(summary));

  expect(samples.filter((s) => s.status >= 500)).toEqual([]);
  expect(
    samples.filter((s) => s.status >= 400).map((s) => `${s.name} ${String(s.status)}`),
  ).toEqual([]);
  expect(summary.leituraP95).toBeLessThan(LIMITS.readP95);
  expect(summary.escritaP95).toBeLessThan(LIMITS.writeP95);
});
