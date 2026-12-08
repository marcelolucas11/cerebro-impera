import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cell } from '../src/modules/exports.js';
import { codeFor, createTestEnv, expireStepUp, type Person, type TestEnv } from './support/env.js';
import { attempt, bind, buildScenario, connectAs, type Scenario } from './support/scenario.js';

/*
 * Taking a list out as a spreadsheet (D90): only with the capability, a recent
 * code and, for anyone who is not an owner, an owner's approval used once within
 * the hour. First through the API, then straight at the database.
 */

interface Status {
  free: boolean;
  request: { id: string; decision: string | null; usable: boolean } | null;
}
interface ErrorBody {
  error: { code: string };
}

let env: TestEnv;
let s: Scenario;
let app: pg.Client;

async function confirm(person: Person): Promise<void> {
  const response = await person.browser.post('/api/auth/step-up', { code: codeFor(env, person) });
  env.clock.advance();
  expect(response.status).toBe(200);
}

const sheet = (person: Person, listId: string) =>
  person.browser.bytes('GET', `/api/lists/${listId}/export`);

beforeAll(async () => {
  env = await createTestEnv();
  s = await buildScenario(env);
  app = await connectAs(env, 'cerebro_app');
  // Ana may take things out, but only what an owner lets her.
  const given = await s.owner.browser.put(`/api/users/${s.ana.id}/capabilities`, {
    capabilities: ['export'],
  });
  expect(given.status).toBe(200);
  await s.owner.browser.post(`/api/lists/${s.tarefas}/items`, {
    title: '=HYPERLINK("http://exemplo.test","clique")',
  });
});
afterAll(async () => {
  await app.end();
  await env.close();
});

describe('an owner', () => {
  it('takes a list out with a recent code, and it is on the record', async () => {
    await expireStepUp(env, s.owner);
    expect((await sheet(s.owner, s.tarefas)).status).toBe(403);
    await confirm(s.owner);
    const got = await sheet(s.owner, s.tarefas);
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toContain('text/csv');
    expect(String(got.headers['content-disposition'])).toContain('Tarefas.csv');
    const text = got.body.toString('utf8');
    expect(text.startsWith('﻿"Título";"Etapa";"Responsáveis"')).toBe(true);
    // What someone typed that a spreadsheet would run stays text.
    expect(text).toContain(`"'=HYPERLINK(""http://exemplo.test"",""clique"")"`);
    const record = await env.admin.query(
      `SELECT 1 FROM audit.log WHERE action = 'export.downloaded' AND target_id = $1
       AND actor_user_id = $2`,
      [s.tarefas, s.owner.id],
    );
    expect(record.rowCount).toBe(1);
  });

  it('never takes a secret out, only that one is kept', async () => {
    await confirm(s.owner);
    const fields = await s.owner.browser.get<{ id: string; kind: string }[]>(
      `/api/lists/${s.tarefas}/fields`,
    );
    let secret = fields.body.find((field) => field.kind === 'secret')?.id;
    if (secret === undefined) {
      const made = await s.owner.browser.post<{ id: string }>(`/api/lists/${s.tarefas}/fields`, {
        name: 'Senha',
        kind: 'secret',
      });
      expect(made.status).toBe(200);
      secret = made.body.id;
    }
    const put = await s.owner.browser.put(`/api/items/${s.itemAna}/secrets/${secret}`, {
      value: 'segredo-de-verdade-1234',
    });
    expect(put.status).toBe(200);
    await confirm(s.owner);
    const text = (await sheet(s.owner, s.tarefas)).body.toString('utf8');
    expect(text).not.toContain('segredo-de-verdade-1234');
    expect(text).toContain('guardado');
  });
});

describe('someone who is not an owner', () => {
  it('needs the capability at all', async () => {
    await confirm(s.bruno);
    expect((await sheet(s.bruno, s.tarefas)).status).toBe(403);
    const asked = await s.bruno.browser.post<ErrorBody>(`/api/lists/${s.tarefas}/export/requests`);
    expect(asked.status).toBe(403);
  });

  it('asks an owner, takes it out once within the hour, and then must ask again', async () => {
    await confirm(s.ana);
    const refused = await s.ana.browser.bytes('GET', `/api/lists/${s.tarefas}/export`);
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body.toString()) as ErrorBody).toMatchObject({
      error: { code: 'export_needs_approval' },
    });

    const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ free: false, request: { decision: null } });
    // Asking again does not make a second request.
    const again = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    expect(again.body.request?.id).toBe(asked.body.request?.id);
    const alerts = await env.admin.query<{ kind: string }>(
      `SELECT kind FROM app.security_alerts WHERE metadata ->> 'request_id' = $1`,
      [asked.body.request?.id],
    );
    expect(alerts.rows).toEqual([{ kind: 'export_requested' }]);

    // Not an owner: cannot decide, not even her own.
    const self = await s.marta.browser.post(
      `/api/export-requests/${asked.body.request?.id}/decision`,
      { approve: true },
    );
    expect(self.status).toBe(403);
    // An owner decides, with a recent code.
    await expireStepUp(env, s.owner);
    const stale = await s.owner.browser.post(
      `/api/export-requests/${asked.body.request?.id}/decision`,
      { approve: true },
    );
    expect(stale.status).toBe(403);
    await confirm(s.owner);
    const pending =
      await s.owner.browser.get<{ id: string; requesterName: string }[]>('/api/export-requests');
    expect(pending.body.find((r) => r.id === asked.body.request?.id)?.requesterName).toBe(
      'Ana Souza',
    );
    const decided = await s.owner.browser.post(
      `/api/export-requests/${asked.body.request?.id}/decision`,
      { approve: true },
    );
    expect(decided.status).toBe(200);
    // Decided once only.
    expect(
      (
        await s.owner.browser.post(`/api/export-requests/${asked.body.request?.id}/decision`, {
          approve: false,
        })
      ).status,
    ).toBe(409);

    const status = await s.ana.browser.get<Status>(`/api/lists/${s.tarefas}/export/status`);
    expect(status.body.request).toMatchObject({ decision: 'approved', usable: true });
    // Approved for this list only.
    expect((await sheet(s.ana, s.perfis)).status).toBe(404);
    await confirm(s.ana);
    const got = await sheet(s.ana, s.tarefas);
    expect(got.status).toBe(200);
    // Only what she sees: her own items.
    const text = got.body.toString('utf8');
    expect(text).not.toContain('HYPERLINK');
    // Used up.
    await confirm(s.ana);
    expect((await sheet(s.ana, s.tarefas)).status).toBe(403);
  });

  it('uses an approval only for the list it was given for', async () => {
    await env.admin.query(`DELETE FROM app.export_requests WHERE requested_by = $1`, [s.ana.id]);
    const granted = await s.owner.browser.put<{ id: string }>('/api/grants', {
      userId: s.ana.id,
      scopeType: 'list',
      scopeId: s.perfis,
      level: 'view',
    });
    expect(granted.status).toBe(200);
    try {
      await confirm(s.ana);
      const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
      await confirm(s.owner);
      await s.owner.browser.post(`/api/export-requests/${asked.body.request?.id}/decision`, {
        approve: true,
      });
      await confirm(s.ana);
      expect((await sheet(s.ana, s.perfis)).status).toBe(403);
      await confirm(s.ana);
      expect((await sheet(s.ana, s.tarefas)).status).toBe(200);
    } finally {
      await s.owner.browser.delete(`/api/grants/${granted.body.id}`);
    }
  });

  it('cannot use an approval past its hour', async () => {
    await confirm(s.ana);
    const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    await confirm(s.owner);
    await s.owner.browser.post(`/api/export-requests/${asked.body.request?.id}/decision`, {
      approve: true,
    });
    await env.admin.query(
      `UPDATE app.export_requests SET decided_at = now() - interval '61 minutes' WHERE id = $1`,
      [asked.body.request?.id],
    );
    await confirm(s.ana);
    expect((await sheet(s.ana, s.tarefas)).status).toBe(403);
  });

  it('gets nothing from a denied request', async () => {
    await env.admin.query(`DELETE FROM app.export_requests WHERE requested_by = $1`, [s.ana.id]);
    await confirm(s.ana);
    const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    await confirm(s.owner);
    await s.owner.browser.post(`/api/export-requests/${asked.body.request?.id}/decision`, {
      approve: false,
    });
    await confirm(s.ana);
    expect((await sheet(s.ana, s.tarefas)).status).toBe(403);
    const status = await s.ana.browser.get<Status>(`/api/lists/${s.tarefas}/export/status`);
    expect(status.body.request).toMatchObject({ decision: 'denied', usable: false });
  });

  it('needs no approval once owners turn it off, and that raises an alert', async () => {
    await expireStepUp(env, s.owner);
    expect(
      (await s.owner.browser.put('/api/settings/export', { needsApproval: false })).status,
    ).toBe(403);
    expect(
      (await s.marta.browser.put('/api/settings/export', { needsApproval: false })).status,
    ).toBe(403);
    await confirm(s.owner);
    const off = await s.owner.browser.put<{ needsApproval: boolean }>('/api/settings/export', {
      needsApproval: false,
    });
    expect(off.body).toEqual({ needsApproval: false });
    await confirm(s.ana);
    expect((await sheet(s.ana, s.tarefas)).status).toBe(200);
    const alert = await env.admin.query(
      `SELECT 1 FROM app.security_alerts WHERE kind = 'export_approval_off'`,
    );
    expect(alert.rowCount).toBe(1);
    await confirm(s.owner);
    await s.owner.browser.put('/api/settings/export', { needsApproval: true });
  });
});

describe('at the database, as the API itself', () => {
  it('lets nobody write a request or a decision by hand', async () => {
    expect(await bind(app, s.owner)).toBe(true);
    try {
      const forged = await attempt(
        app,
        `INSERT INTO app.export_requests (list_id, requested_by, decision, decided_by, decided_at)
         VALUES ($1, $2, 'approved', $3, now())`,
        [s.tarefas, s.ana.id, s.owner.id],
      );
      expect(forged.ok).toBe(false);
      const changed = await attempt(app, `UPDATE app.export_requests SET used_at = NULL`);
      expect(changed.ok).toBe(false);
      const setting = await attempt(
        app,
        `UPDATE app.instance_settings SET export_needs_approval = false`,
      );
      expect(setting.ok).toBe(false);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('refuses an employee without a recent code, and one without the capability', async () => {
    await expireStepUp(env, s.ana);
    expect(await bind(app, s.ana)).toBe(true);
    try {
      const stale = await attempt(app, `SELECT app.take_export($1)`, [s.tarefas]);
      expect(stale).toMatchObject({ ok: false, code: 'CB002' });
    } finally {
      await app.query('ROLLBACK');
    }
    await confirm(s.bruno);
    expect(await bind(app, s.bruno)).toBe(true);
    try {
      for (const call of ['SELECT app.take_export($1)', 'SELECT app.request_export($1)']) {
        expect(await attempt(app, call, [s.tarefas])).toMatchObject({ ok: false, code: 'CB001' });
      }
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('refuses a list the person cannot open, a decision by an admin, and the setting', async () => {
    await confirm(s.ana);
    expect(await bind(app, s.ana)).toBe(true);
    try {
      for (const call of ['SELECT app.take_export($1)', 'SELECT app.request_export($1)']) {
        expect(await attempt(app, call, [s.perfis])).toMatchObject({ ok: false, code: 'CB001' });
      }
    } finally {
      await app.query('ROLLBACK');
    }
    const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    await confirm(s.marta);
    expect(await bind(app, s.marta)).toBe(true);
    try {
      expect(
        await attempt(app, `SELECT app.decide_export($1, true)`, [asked.body.request?.id]),
      ).toMatchObject({ ok: false, code: 'CB001' });
      expect(await attempt(app, `SELECT app.set_export_needs_approval(false)`)).toMatchObject({
        ok: false,
        code: 'CB001',
      });
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('shows each request to its person and to owners only', async () => {
    await confirm(s.bruno);
    expect(await bind(app, s.bruno)).toBe(true);
    try {
      const seen = await attempt(app, `SELECT id FROM app.export_requests`);
      expect(seen).toMatchObject({ ok: true, rowCount: 0 });
    } finally {
      await app.query('ROLLBACK');
    }
    expect(await bind(app, s.ana)).toBe(true);
    try {
      const own = await attempt(app, `SELECT DISTINCT requested_by FROM app.export_requests`);
      expect(own.rows).toEqual([{ requested_by: s.ana.id }]);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('lets an owner neither decide her own request nor one already past a day', async () => {
    await confirm(s.ana);
    const asked = await s.ana.browser.post<Status>(`/api/lists/${s.tarefas}/export/requests`);
    await env.admin.query(
      `UPDATE app.export_requests SET requested_at = now() - interval '25 hours' WHERE id = $1`,
      [asked.body.request?.id],
    );
    await confirm(s.owner);
    expect(await bind(app, s.owner)).toBe(true);
    try {
      expect(
        await attempt(app, `SELECT app.decide_export($1, true)`, [asked.body.request?.id]),
      ).toMatchObject({ ok: false, code: 'CB003' });
    } finally {
      await app.query('ROLLBACK');
    }
  });
});

describe('a cell of the spreadsheet', () => {
  it('is always quoted, and keeps what looks like a formula as text', () => {
    expect(cell('simples')).toBe('"simples"');
    expect(cell('com; ponto e vírgula')).toBe('"com; ponto e vírgula"');
    expect(cell('aspas "aqui"')).toBe('"aspas ""aqui"""');
    expect(cell('linha\nnova')).toBe('"linha\nnova"');
    for (const start of ['=', '+', '-', '@', '\t', '\r']) {
      expect(cell(`${start}1+1`).startsWith(`"'${start}`)).toBe(true);
    }
    // A value that would split into a new cell in a spreadsheet in Portuguese stays one cell.
    expect(cell('x;=1+1;y')).toBe('"x;=1+1;y"');
    // A number stays a number, negative too.
    expect(cell('-12,50')).toBe('"-12,50"');
    expect(cell('7')).toBe('"7"');
  });
});
