import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cerebro, CerebroError } from '../src/importer/cerebro.js';
import { ClickUp, isClickUpFile, type CuComment, type CuTask } from '../src/importer/clickup.js';
import { readBody, type Http, type HttpRequest } from '../src/importer/http.js';
import { compare, importItems, importStructure, type ImportContext } from '../src/importer/run.js';
import { ImportState } from '../src/importer/state.js';
import {
  addPerson,
  codeFor,
  createTestEnv,
  ORIGIN,
  setUpOwner,
  type Person,
  type TestEnv,
} from './support/env.js';

/*
 * The ClickUp import (D97), end to end: a ClickUp that answers from memory,
 * the real API in front of a real database, and the importer between them,
 * signed in as an owner from a device someone approved.
 */

const SP = 'America/Sao_Paulo';
const TOKEN = 'pk_1234567_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
const FILE_URL = 'https://t1.p.clickup-attachments.com/t1/a1/pedido.pdf';
const FILE = Buffer.from('%PDF-1.4 pedido de teste\n');

// ---- A ClickUp that answers from memory ----------------------------------------------

const statuses = [
  { status: 'novo', color: '#d3d3d3', type: 'open', orderindex: 0 },
  { status: 'em andamento', color: '#4194f6', type: 'custom', orderindex: 1 },
  { status: 'cancelado', color: '#e50000', type: 'closed', orderindex: 2 },
];
const fields = [
  { id: 'cf-resp', name: 'Equipe', type: 'users' },
  {
    id: 'cf-forn',
    name: 'Categoria',
    type: 'drop_down',
    type_config: {
      options: [
        { id: 'op-a', name: 'Categoria A', color: '#ff7800', orderindex: 0 },
        { id: 'op-b', name: 'Categoria B', color: null, orderindex: 1 },
      ],
    },
  },
  { id: 'cf-data', name: 'Data do pedido', type: 'date' },
  { id: 'cf-revisado', name: 'Revisado', type: 'checkbox' },
  { id: 'cf-valor', name: 'Valor', type: 'currency', type_config: { currency_type: 'BRL' } },
  { id: 'cf-site', name: 'Site', type: 'url' },
  { id: 'cf-arq', name: 'Arquivos', type: 'attachment' },
  { id: 'cf-votos', name: 'Votos', type: 'votes' },
];
const ana = { id: 11, username: 'Ana Souza', email: 'ana@exemplo.test' };
const ghost = { id: 12, username: 'Fulano', email: 'fulano@fora.test' };
const at = (y: number, m: number, d: number, h = 15) => String(Date.UTC(y, m - 1, d, h));

const pedidos: CuTask[] = [
  {
    id: 't1',
    name: 'Pedido da vitrine',
    markdown_description: 'Separar **dois** itens',
    status: { status: 'em andamento' },
    priority: { priority: 'high' },
    start_date: at(2026, 3, 1),
    due_date: at(2026, 3, 10),
    assignees: [ana, ghost],
    tags: [{ name: 'urgente' }],
    checklists: [
      {
        id: 'cl1',
        name: 'Passos',
        items: [
          { id: 'ci2', name: 'Embalar', resolved: false, orderindex: 1 },
          { id: 'ci1', name: 'Separar', resolved: true, orderindex: 0 },
        ],
      },
    ],
    custom_fields: [
      { id: 'cf-resp', type: 'users', value: [ana] },
      { id: 'cf-forn', type: 'drop_down', value: 1 },
      { id: 'cf-data', type: 'date', value: at(2026, 2, 20) },
      { id: 'cf-revisado', type: 'checkbox', value: 'true' },
      { id: 'cf-valor', type: 'currency', value: '150.5' },
      { id: 'cf-site', type: 'url', value: 'sem esquema' },
      {
        id: 'cf-arq',
        type: 'attachment',
        value: [{ id: 'a1', title: 'pedido.pdf', url: FILE_URL, size: FILE.length }],
      },
    ],
  },
  { id: 't2', name: 'Separar itens', parent: 't1', status: { status: 'novo' } },
  { id: 't3', name: 'Conferir estoque', parent: 't2', status: { status: 'em análise' } },
  {
    id: 't4',
    name: 'Pedido antigo',
    status: { status: 'cancelado' },
    tags: [{ name: 'revisão' }],
  },
];
const tarefas: CuTask[] = [{ id: 't5', name: 'Revisar agenda', status: { status: 'to do' } }];

/** Thirty comments on the first task, newest first as ClickUp gives them; one has a reply. */
const comments: CuComment[] = Array.from({ length: 30 }, (_, n) => ({
  id: `c${String(n)}`,
  comment_text: `comentário ${String(n)}`,
  user: n % 2 === 0 ? ana : ghost,
  date: String(Date.UTC(2026, 0, 1) + n * 60_000),
  reply_count: n === 3 ? 1 : 0,
})).reverse();

interface Fake {
  http: Http;
  calls: HttpRequest[];
  /** Fails this many task requests with a 500 before answering. */
  failNext: { task: number; rateLimit: number; comments: number };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  const bytes = Buffer.from(JSON.stringify(body));
  return Promise.resolve({
    status,
    header: (name: string) => headers[name.toLowerCase()] ?? null,
    setCookies: [],
    body: Readable.from([bytes]),
  });
}

function fakeClickUp(): Fake {
  const fake: Fake = {
    http: () => json(500, {}),
    calls: [],
    failNext: { task: 0, rateLimit: 0, comments: 0 },
  };
  fake.http = (request) => {
    fake.calls.push(request);
    const url = new URL(request.url);
    if (url.hostname !== 'api.clickup.com') {
      expect(request.headers.authorization).toBeUndefined();
      if (request.url !== FILE_URL) return json(404, {});
      return Promise.resolve({
        status: 200,
        header: (name: string) =>
          ({ 'content-length': String(FILE.length), 'content-type': 'application/pdf' })[name] ??
          null,
        setCookies: [],
        body: Readable.from([FILE.subarray(0, 5), FILE.subarray(5)]),
      });
    }
    expect(request.headers.authorization).toBe(TOKEN);
    if (fake.failNext.rateLimit > 0) {
      fake.failNext.rateLimit -= 1;
      return json(429, { err: 'Rate limit' }, { 'x-ratelimit-reset': '0' });
    }
    const path = url.pathname.replace('/api/v2', '');
    const page = Number(url.searchParams.get('page') ?? '0');
    switch (path) {
      case '/team':
        return json(200, { teams: [{ id: 'w1', name: 'Empresa' }] });
      case '/team/w1/space':
        return json(200, { spaces: [{ id: 's1', name: 'Projetos' }] });
      case '/space/s2':
        return json(200, { id: 's2', name: 'Arquivo' });
      case '/space/s2/folder':
        return json(200, { folders: [] });
      case '/space/s2/list':
        return json(200, { lists: [{ id: 'l4', name: 'Concluídos', statuses: [] }] });
      case '/list/l4/field':
        return json(200, { fields: [] });
      case '/list/l4/task':
        return json(200, { tasks: [{ id: 't6', name: 'Registro 1' }], last_page: true });
      case '/task/t6/comment':
        if (fake.failNext.comments > 0) {
          fake.failNext.comments -= 1;
          return json(404, {});
        }
        return json(200, {
          comments: [{ id: 'c-t6', comment_text: 'concluído', user: ana, date: at(2026, 4, 1) }],
        });
      case '/space/s1':
        return json(200, { id: 's1', name: 'Projetos' });
      case '/space/s1/folder':
        return json(200, {
          folders: [
            { id: 'f1', name: 'Equipe' },
            { id: 'f9', name: 'Antiga', archived: true },
          ],
        });
      case '/folder/f1/list':
        return json(200, { lists: [{ id: 'l1', name: 'Pedidos', statuses }] });
      case '/space/s1/list':
        return json(200, {
          lists: [
            { id: 'l2', name: 'Rotina' },
            { id: 'l3', name: 'Arquivada', archived: true },
          ],
        });
      case '/list/l2':
        return json(200, {
          id: 'l2',
          name: 'Rotina',
          statuses: [{ status: 'to do', type: 'open' }],
        });
      case '/list/l1/field':
        return json(200, { fields });
      case '/list/l2/field':
        return json(200, { fields: [] });
      case '/list/l1/task': {
        const all = page === 0 ? pedidos.slice(0, 2) : pedidos.slice(2);
        return json(200, { tasks: all, last_page: page >= 1 });
      }
      case '/list/l2/task':
        return json(200, { tasks: tarefas, last_page: true });
      case '/task/t1':
        if (fake.failNext.task > 0) {
          fake.failNext.task -= 1;
          return json(500, {});
        }
        return json(200, {
          ...pedidos[0],
          attachments: [
            { id: 'a1', title: 'pedido.pdf', url: FILE_URL, size: FILE.length, extension: 'pdf' },
            { id: 'a2', title: 'Planilha no Drive', url: 'https://drive.google.com/x', size: 0 },
          ],
        });
      case '/task/t1/comment': {
        const start = url.searchParams.get('start_id');
        const from = start === null ? 0 : comments.findIndex((c) => c.id === start);
        return json(200, { comments: comments.slice(from, from + 25) });
      }
      case '/comment/c3/reply':
        return json(200, {
          comments: [{ id: 'r1', comment_text: 'respondido', user: ana, date: at(2026, 1, 2) }],
        });
      default:
        if (/^\/task\/t\d+(\/comment)?$/.test(path)) {
          return json(200, path.endsWith('comment') ? { comments: [] } : { attachments: [] });
        }
        return json(404, { err: `unknown ${path}` });
    }
  };
  return fake;
}

// ---- The Cérebro, through the API ------------------------------------------------------

function cerebroHttp(app: FastifyInstance): Http {
  return async (request) => {
    const url = new URL(request.url);
    const response = await app.inject({
      method: request.method,
      url: `${url.pathname}${url.search}`,
      headers: request.headers,
      remoteAddress: '10.9.0.7',
      ...(request.body === undefined ? {} : { payload: request.body }),
    });
    const cookies = response.headers['set-cookie'];
    return {
      status: response.statusCode,
      header: (name: string) => {
        const value = response.headers[name.toLowerCase()];
        return value === undefined ? null : String(value);
      },
      setCookies: cookies === undefined ? [] : Array.isArray(cookies) ? cookies : [cookies],
      body: Readable.from([response.rawPayload]),
    };
  };
}

let env: TestEnv;
let owner: Person;
let anaPerson: Person;
let dir: string;
let fake: Fake;
let clickup: ClickUp;

const newCerebro = (state: ImportState) =>
  new Cerebro({
    http: cerebroHttp(env.app),
    base: 'http://api:3000',
    origin: ORIGIN,
    device: state.device,
  });

async function signIn(cerebro: Cerebro, person: Person, password = person.password) {
  env.clock.advance();
  return cerebro.signIn({
    email: person.email,
    password,
    code: () => Promise.resolve(codeFor(env, person)),
  });
}

const context = (state: ImportState, cerebro: Cerebro | null): ImportContext => ({
  clickup,
  cerebro,
  state,
  timeZone: SP,
  say: () => undefined,
});

beforeAll(async () => {
  env = await createTestEnv();
  owner = await setUpOwner(env);
  anaPerson = await addPerson(env, owner, {
    email: 'ana@exemplo.test',
    name: 'Ana Souza',
    role: 'employee',
  });
  dir = mkdtempSync(join(tmpdir(), 'cerebro-import-'));
  fake = fakeClickUp();
  clickup = new ClickUp({ http: fake.http, token: TOKEN, sleep: () => Promise.resolve() });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await env.close();
});

describe('the importer signing in', () => {
  it('waits for its device to be approved, and is then an owner like any other', async () => {
    const state = new ImportState(dir);
    const cerebro = newCerebro(state);
    expect(await signIn(cerebro, owner)).toBe('device_pending');
    state.device = cerebro.device;
    expect(state.device).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(join(dir, 'estado.json')).mode & 0o777).toBe(0o600);

    const devices = await owner.browser.get<{ id: string; status: string }[]>('/api/devices');
    const pending = devices.body.find((device) => device.status === 'pending');
    expect(pending).toBeDefined();
    expect(
      (
        await owner.browser.post(`/api/devices/${pending?.id ?? ''}/decision`, {
          decision: 'approve',
        })
      ).status,
    ).toBe(200);

    const again = newCerebro(new ImportState(dir));
    expect(await signIn(again, owner)).toBe('signed_in');
    await again.signOut();
  });

  it('refuses anyone who is not an owner, and a wrong password', async () => {
    const state = new ImportState(join(dir, 'ana'));
    const cerebro = newCerebro(state);
    await expect(signIn(cerebro, owner, 'senha-errada-de-teste-1')).rejects.toBeInstanceOf(
      CerebroError,
    );
    const asking = newCerebro(state);
    expect(await signIn(asking, anaPerson)).toBe('device_pending');
    state.device = asking.device;
    const devices = await owner.browser.get<{ id: string; status: string }[]>('/api/devices');
    for (const device of devices.body.filter((d) => d.status === 'pending')) {
      await owner.browser.post(`/api/devices/${device.id}/decision`, { decision: 'approve' });
    }
    const before = await env.admin.query(
      'SELECT 1 FROM auth.sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [anaPerson.id],
    );
    await expect(signIn(newCerebro(state), anaPerson)).rejects.toThrow('só um Dono');
    // And the session it opened did not stay open.
    const after = await env.admin.query(
      'SELECT 1 FROM auth.sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [anaPerson.id],
    );
    expect(after.rowCount).toBe(before.rowCount);
  });
});

describe('a space brought over', () => {
  let state: ImportState;
  let cerebro: Cerebro;
  beforeAll(async () => {
    state = new ImportState(dir);
    cerebro = newCerebro(state);
    expect(await signIn(cerebro, owner)).toBe('signed_in');
  });

  it('is described first, without writing anything', async () => {
    const before = await owner.browser.get<{ spaces: unknown[] }>('/api/tree');
    const report = await importStructure(context(state, null), 's1');
    const text = report.text();
    expect(text).toContain('Simulação da estrutura do espaço "Projetos"');
    expect(text).toContain('Etapas: Novo (open), Em andamento (active), Cancelado (closed)');
    expect(text).toContain('Etiquetas (labels)');
    expect(text).toContain('campo "Votos" (votes) não importado');
    expect(text).not.toContain('Arquivada');
    const items = await importItems(context(state, null), 's1');
    expect(items.text()).toContain('subtarefa de subtarefa');
    expect((await owner.browser.get<{ spaces: unknown[] }>('/api/tree')).body).toEqual(before.body);
    expect(state.count('space')).toBe(0);
  });

  it('gets its structure: space, folders, lists, stages and fields, once', async () => {
    fake.failNext.rateLimit = 2;
    const report = await importStructure(context(state, cerebro), 's1');
    expect(report.text()).toContain('Estrutura pronta');
    const tree = await owner.browser.get<{
      spaces: { id: string; name: string }[];
      folders: { name: string }[];
      lists: { id: string; name: string; folderId: string | null }[];
    }>('/api/tree');
    expect(tree.body.spaces.map((space) => space.name)).toEqual(['Projetos']);
    expect(tree.body.folders.map((folder) => folder.name)).toEqual(['Equipe']);
    expect(tree.body.lists.map((list) => list.name).sort()).toEqual(['Pedidos', 'Rotina']);

    const listId = state.get('list:l1') ?? '';
    const stages = await owner.browser.get<{ name: string; color: string; kind: string }[]>(
      `/api/lists/${listId}/stages`,
    );
    expect(stages.body.map((stage) => [stage.name, stage.color, stage.kind])).toEqual([
      ['Novo', '#d3d3d3', 'open'],
      ['Em andamento', '#4194f6', 'active'],
      ['Cancelado', '#e50000', 'closed'],
    ]);
    const made = await owner.browser.get<{ name: string; kind: string }[]>(
      `/api/lists/${listId}/fields`,
    );
    expect(made.body.map((field) => `${field.name}:${field.kind}`)).toEqual([
      'Equipe:people',
      'Categoria:select',
      'Data do pedido:date',
      'Revisado:checkbox',
      'Valor:money',
      'Site:url',
      'Arquivos:files',
      'Etiquetas:labels',
    ]);

    // Again: nothing new.
    await importStructure(context(state, cerebro), 's1');
    const after = await owner.browser.get<{ spaces: unknown[]; lists: unknown[] }>('/api/tree');
    expect(after.body.spaces).toHaveLength(1);
    expect(after.body.lists).toHaveLength(2);
    expect((await owner.browser.get<unknown[]>(`/api/lists/${listId}/fields`)).body).toHaveLength(
      8,
    );

    // Access for Ana, as the maintainer gives it between the two steps.
    expect(
      (
        await owner.browser.put('/api/grants', {
          userId: anaPerson.id,
          scopeType: 'list',
          scopeId: listId,
          level: 'edit',
        })
      ).status,
    ).toBe(200);
  });

  it('gets its items with values, people, checklist, comments and attachments', async () => {
    fake.failNext.task = 1;
    const report = await importItems(context(state, cerebro), 's1');
    const text = report.text();
    expect(text).toContain('Itens criados agora: 4; já existiam: 0; com erro: 0');
    expect(text).toContain('Comentários: 31; anexos: 1; links de anexos de fora: 1');
    expect(text).toContain('responsável sem conta ativa no Cérebro: fulano@fora.test');
    expect(text).toContain('campo "Site": valor recusado (invalid_url)');
    expect(text).toContain('status "em análise" sem etapa');

    const listId = state.get('list:l1') ?? '';
    const itemId = state.get('task:t1') ?? '';
    const items = await owner.browser.get<
      {
        id: string;
        title: string;
        description: string;
        priority: number | null;
        startDate: string | null;
        dueDate: string | null;
        parentId: string | null;
        assignees: { id: string }[] | string[];
        fields: Record<string, unknown>;
      }[]
    >(`/api/lists/${listId}/items`);
    expect(items.body).toHaveLength(4);
    const item = items.body.find((candidate) => candidate.id === itemId);
    expect(item).toMatchObject({
      title: 'Pedido da vitrine',
      description: 'Separar **dois** itens',
      priority: 2,
      startDate: '2026-03-01',
      dueDate: '2026-03-10',
    });
    const fieldsByName = new Map(
      (
        await owner.browser.get<
          { id: string; name: string; config: { options?: { id: string; name: string }[] } }[]
        >(`/api/lists/${listId}/fields`)
      ).body.map((field) => [field.name, field]),
    );
    const value = (name: string) => item?.fields[fieldsByName.get(name)?.id ?? ''];
    expect(value('Equipe')).toEqual([anaPerson.id]);
    expect(value('Categoria')).toBe(
      fieldsByName.get('Categoria')?.config.options?.find((option) => option.name === 'Categoria B')
        ?.id,
    );
    expect(value('Data do pedido')).toBe('2026-02-20');
    expect(value('Revisado')).toBe(true);
    expect(value('Valor')).toBe(15050);
    expect(value('Site')).toBeUndefined();
    expect(value('Etiquetas')).toEqual([
      fieldsByName.get('Etiquetas')?.config.options?.find((option) => option.name === 'urgente')
        ?.id,
    ]);
    const attachmentId = state.get('attachment:a1') ?? '';
    expect(value('Arquivos')).toEqual([attachmentId]);

    // Subtasks: one level, the grandchild under the top task.
    const sub = items.body.filter((candidate) => candidate.parentId === itemId).map((c) => c.title);
    expect(sub.sort()).toEqual(['Conferir estoque', 'Separar itens']);

    const people = await owner.browser.get<{ id: string }[]>(`/api/items/${itemId}/people`);
    expect(people.status).toBe(200);
    const checklist = await owner.browser.get<{ text: string; done: boolean }[]>(
      `/api/items/${itemId}/checklist`,
    );
    expect(checklist.body.map((check) => [check.text, check.done])).toEqual([
      ['Separar', true],
      ['Embalar', false],
    ]);
    const thread = await owner.browser.get<{ body: string }[]>(`/api/items/${itemId}/comments`);
    expect(thread.body).toHaveLength(32);
    // First the link to what stayed outside ClickUp, then the comments, oldest first.
    expect(thread.body[1]?.body).toBe(
      'De Ana Souza, em 31/12/2025, 21:00 (no ClickUp):\n\ncomentário 0',
    );
    expect(thread.body.some((comment) => comment.body.startsWith('↳ Resposta de Ana Souza'))).toBe(
      true,
    );
    expect(
      thread.body.some((comment) => comment.body.split('\n')[1] === 'https://drive.google.com/x'),
    ).toBe(true);

    // The file, whole, behind the same checks as any upload.
    const content = await env.app.inject({
      method: 'GET',
      url: `/api/attachments/${attachmentId}/content`,
      headers: {
        cookie: [...owner.browser.cookies].map(([name, v]) => `${name}=${v}`).join('; '),
        'user-agent': owner.browser.userAgent,
      },
    });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload).toEqual(FILE);

    // Nothing but ids in what the importer keeps.
    const saved = readFileSync(join(dir, 'estado.json'), 'utf8');
    expect(saved).not.toContain('Pedido da vitrine');
    expect(saved).not.toContain('comentário');
    expect(saved).not.toContain(TOKEN);
  });

  it('brings only what was missing when run again', async () => {
    const listId = state.get('list:l1') ?? '';
    const report = await importItems(context(state, cerebro), 's1');
    expect(report.text()).toContain('Itens criados agora: 0; já existiam: 4');
    expect(report.text()).toContain('Comentários: 0; anexos: 0');
    expect((await owner.browser.get<unknown[]>(`/api/lists/${listId}/items`)).body).toHaveLength(4);
    const check = await compare(context(state, cerebro), 's1');
    expect(check.text()).toContain('"Equipe › Pedidos": 4 no ClickUp, 4 no Cérebro (ok)');
    expect(check.text()).toContain('"Rotina": 1 no ClickUp, 1 no Cérebro (ok)');
  });

  it("left the history and the audit in the owner's name", async () => {
    const history = await env.admin.query<{ n: string }>(
      'SELECT count(*) AS n FROM app.item_changes WHERE actor = $1',
      [owner.id],
    );
    expect(Number(history.rows[0]?.n)).toBeGreaterThan(0);
    const audit = await env.admin.query(
      `SELECT 1 FROM audit.log WHERE actor_user_id = $1 AND action = 'item.assignees_changed'`,
      [owner.id],
    );
    expect(audit.rowCount).toBeGreaterThan(0);
  });
});

describe('a run that stops halfway', () => {
  it('is picked up where it stopped, with nothing created twice', async () => {
    const state = new ImportState(dir);
    const cerebro = newCerebro(state);
    expect(await signIn(cerebro, owner)).toBe('signed_in');
    await importStructure(context(state, cerebro), 's2');
    fake.failNext.comments = 1;
    const first = await importItems(context(state, cerebro), 's2');
    expect(first.text()).toContain('tarefa t6: não importada');
    expect(first.text()).toContain('Itens criados agora: 1; já existiam: 0; com erro: 1');
    const second = await importItems(context(state, cerebro), 's2');
    expect(second.text()).toContain('Itens criados agora: 0; já existiam: 1; com erro: 0');
    expect(second.text()).toContain('Comentários: 1');
    const itemId = state.get('task:t6') ?? '';
    const thread = await owner.browser.get<{ body: string }[]>(`/api/items/${itemId}/comments`);
    expect(thread.body).toHaveLength(1);
    const items = await owner.browser.get<unknown[]>(
      `/api/lists/${state.get('list:l4') ?? ''}/items`,
    );
    expect(items.body).toHaveLength(1);
    // Items before their structure: refused, with what to do.
    await expect(
      importItems(context(new ImportState(join(dir, 'vazio')), cerebro), 's2'),
    ).rejects.toThrow('rode "structure" antes');
    await cerebro.signOut();
  });
});

describe('a file that does not match its size', () => {
  it('is not kept: the upload is cancelled, bigger or smaller', async () => {
    const state = new ImportState(dir);
    const cerebro = newCerebro(state);
    expect(await signIn(cerebro, owner)).toBe('signed_in');
    const itemId = state.get('task:t6') ?? '';
    const chunks = (bytes: Buffer) => Readable.from([bytes]);
    await expect(
      cerebro.upload(
        itemId,
        { name: 'a.txt', size: 4, type: 'text/plain' },
        chunks(Buffer.from('12345678')),
      ),
    ).rejects.toThrow('maior');
    await expect(
      cerebro.upload(
        itemId,
        { name: 'b.txt', size: 9, type: 'text/plain' },
        chunks(Buffer.from('1234')),
      ),
    ).rejects.toThrow('menor');
    const left = await env.admin.query(
      `SELECT status FROM app.attachments WHERE item_id = $1 AND name IN ('a.txt', 'b.txt')`,
      [itemId],
    );
    expect(left.rows.filter((row: { status: string }) => row.status === 'uploading')).toEqual([]);
    await cerebro.signOut();
  });
});

describe('the ClickUp client', () => {
  it('sends the token only to the API and downloads only from ClickUp hosts', async () => {
    expect(isClickUpFile(FILE_URL)).toBe(true);
    for (const url of [
      'http://t1.p.clickup-attachments.com/x',
      'https://clickup-attachments.com.evil.test/x',
      'https://user:pw@t1.p.clickup-attachments.com/x',
      'https://drive.google.com/x',
      'não é url',
    ]) {
      expect(isClickUpFile(url), url).toBe(false);
      await expect(clickup.download(url)).rejects.toThrow('fora do ClickUp');
    }
    const download = await clickup.download(FILE_URL);
    expect(await readBody(download)).toEqual(FILE);
    expect(() => new ClickUp({ http: fake.http, token: 'segredo' })).toThrow('pk_');
  });

  it('gives up after a server that keeps failing, and stops at a refused token', async () => {
    let calls = 0;
    const failing = new ClickUp({
      http: () => {
        calls += 1;
        return json(503, {});
      },
      token: TOKEN,
      sleep: () => Promise.resolve(),
    });
    await expect(failing.teams()).rejects.toThrow('respondeu 503');
    expect(calls).toBe(4);
    const refused = new ClickUp({ http: () => json(401, {}), token: TOKEN });
    await expect(refused.teams()).rejects.toThrow('recusou o token');
  });
});
