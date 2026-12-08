import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './support/env.js';
import { attempt, connectAs } from './support/scenario.js';

/*
 * The sender (D96): its role can call the five routines of phone notices and
 * the e-mailed report, and nothing else; the API's role no longer can.
 */

const SENDER_ROUTINES = [
  'app.push_answered(p_endpoint text, p_ok boolean, p_gone boolean)',
  'app.report_for_mail(p_report uuid)',
  'app.report_mail_failed(p_report uuid)',
  'app.take_pushes(p_limit integer)',
  'app.take_report_mail()',
];

let env: TestEnv;
let sender: pg.Client;
beforeAll(async () => {
  env = await createTestEnv();
  sender = await connectAs(env, 'cerebro_sender');
});
afterAll(async () => {
  await sender.end();
  await env.close();
});

const callable = async (role: string): Promise<string[]> => {
  const found = await env.admin.query<{ f: string }>(
    `SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('app', 'auth', 'authz', 'audit')
       AND has_schema_privilege($1, n.oid, 'USAGE')
       AND has_function_privilege($1, p.oid, 'EXECUTE')
       AND p.prorettype <> 'trigger'::regtype
     ORDER BY 1`,
    [role],
  );
  return found.rows.map((row) => row.f);
};

describe("the sender's role", () => {
  it('can call the five routines of its two jobs, and no other function', async () => {
    expect(await callable('cerebro_sender')).toEqual(SENDER_ROUTINES);
  });

  it('reads and writes no table, and cannot take on anybody', async () => {
    const tables = await env.admin.query<{ t: string }>(
      `SELECT n.nspname || '.' || c.relname AS t
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('app', 'auth', 'authz', 'audit') AND c.relkind IN ('r', 'v', 'm', 'p')
         AND (has_table_privilege('cerebro_sender', c.oid, 'SELECT')
           OR has_table_privilege('cerebro_sender', c.oid, 'INSERT')
           OR has_table_privilege('cerebro_sender', c.oid, 'UPDATE')
           OR has_table_privilege('cerebro_sender', c.oid, 'DELETE'))`,
    );
    expect(tables.rows).toEqual([]);
    await sender.query('BEGIN');
    try {
      for (const statement of [
        'SELECT count(*) FROM app.notifications',
        'SELECT count(*) FROM app.mail_settings',
        `SELECT * FROM authz.begin_request('x', '127.0.0.1')`,
        'SELECT app.notify_due()',
        'SELECT app.purge_trash()',
      ]) {
        expect(await attempt(sender, statement), statement).toMatchObject({
          ok: false,
          code: '42501',
        });
      }
      // What it can call works, with no one behind it.
      expect(await attempt(sender, 'SELECT * FROM app.take_pushes(10)')).toMatchObject({
        ok: true,
      });
    } finally {
      await sender.query('ROLLBACK');
    }
  });

  it('is the only one that can: the API may no longer call these routines', async () => {
    const api = await callable('cerebro_app');
    for (const routine of SENDER_ROUTINES) expect(api).not.toContain(routine);
    for (const role of ['cerebro_auth', 'cerebro_forms']) {
      const theirs = await callable(role);
      for (const routine of SENDER_ROUTINES) expect(theirs).not.toContain(routine);
    }
  });
});
