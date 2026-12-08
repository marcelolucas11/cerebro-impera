import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendReportMail, type MailMessage, type SmtpOptions } from '../src/modules/mail.js';
import { startSender } from '../src/sender/main.js';
import { codeFor, createTestEnv, expireStepUp, type Person, type TestEnv } from './support/env.js';
import { attempt, bind, buildScenario, connectAs, type Scenario } from './support/scenario.js';

/*
 * The weekly report by e-mail (D95): the mail server set by owners only, with a
 * recent code; its password sealed and never read back; the report sent once a
 * week to the owners and the extra addresses, without the sensitive lists.
 */

let env: TestEnv;
let s: Scenario;
let app: pg.Client;
const sent: { server: SmtpOptions; message: MailMessage }[] = [];
let failing = false;
const mailer = (server: SmtpOptions, message: MailMessage): Promise<void> => {
  if (failing) return Promise.reject(new Error('connection refused'));
  sent.push({ server, message });
  return Promise.resolve();
};

async function confirm(person: Person): Promise<void> {
  const answer = await person.browser.post('/api/auth/step-up', { code: codeFor(env, person) });
  env.clock.advance();
  expect(answer.status).toBe(200);
}

const SETTINGS = {
  host: 'smtp.exemplo.test',
  port: 587,
  security: 'starttls',
  username: 'relatorios@exemplo.test',
  password: 'senha-do-servidor-de-email', // gitleaks:allow (senha fictícia de teste)
  fromAddress: 'relatorios@exemplo.test',
  extraRecipients: ['gerente@fora.exemplo.test'],
  weeklyReport: true,
};

beforeAll(async () => {
  env = await createTestEnv();
  env.deps.mailer = mailer;
  s = await buildScenario(env);
  app = await connectAs(env, 'cerebro_app');
});
afterAll(async () => {
  await app.end();
  await env.close();
});

describe('the mail server', () => {
  it('is set by an owner with a recent code, and the password never comes back', async () => {
    await confirm(s.marta);
    expect((await s.marta.browser.put('/api/settings/mail', SETTINGS)).status).toBe(403);
    expect((await s.marta.browser.get('/api/settings/mail')).status).toBe(403);
    await expireStepUp(env, s.owner);
    expect((await s.owner.browser.put('/api/settings/mail', SETTINGS)).status).toBe(403);
    await confirm(s.owner);
    const saved = await s.owner.browser.put<Record<string, unknown>>(
      '/api/settings/mail',
      SETTINGS,
    );
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ host: 'smtp.exemplo.test', hasPassword: true });
    expect(JSON.stringify(saved.body)).not.toContain(SETTINGS.password);
    const stored = await env.admin.query<{ password_sealed: Buffer }>(
      'SELECT password_sealed FROM app.mail_settings',
    );
    expect(stored.rows[0]?.password_sealed.toString('utf8')).not.toContain(SETTINGS.password);
    // A new address outside the app gets the numbers: every owner hears of it.
    const alert = await env.admin.query(
      `SELECT 1 FROM app.security_alerts WHERE kind = 'report_recipient_added'`,
    );
    expect(alert.rowCount).toBe(1);
    // Saved again without a password: the one kept stays.
    await confirm(s.owner);
    const again = await s.owner.browser.put<{ hasPassword: boolean }>('/api/settings/mail', {
      ...SETTINGS,
      password: undefined,
    });
    expect(again.body.hasPassword).toBe(true);
  });

  it('cannot be read for its password or changed by hand, even by an owner', async () => {
    await confirm(s.owner);
    expect(await bind(app, s.owner)).toBe(true);
    try {
      expect(await attempt(app, 'SELECT password_sealed FROM app.mail_settings')).toMatchObject({
        ok: false,
        code: '42501',
      });
      expect(
        await attempt(app, `UPDATE app.mail_settings SET extra_recipients = '{x@y.test}'`),
      ).toMatchObject({ ok: false, code: '42501' });
      expect(await attempt(app, 'SELECT * FROM app.take_report_mail()')).toMatchObject({
        ok: false,
        code: '42501',
      });
    } finally {
      await app.query('ROLLBACK');
    }
    // An admin with a recent code, straight at the database: no.
    await confirm(s.marta);
    expect(await bind(app, s.marta)).toBe(true);
    try {
      expect(
        await attempt(
          app,
          `SELECT app.set_mail_settings('smtp.outro.test', 25, 'tls', '', NULL, 'a@b.test',
                                        '{espiao@fora.test}', true)`,
        ),
      ).toMatchObject({ ok: false, code: 'CB001' });
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('sends a test to the owner who asks, with the password it keeps', async () => {
    sent.length = 0;
    await confirm(s.owner);
    expect((await s.owner.browser.post('/api/settings/mail/test')).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.server).toMatchObject({
      host: 'smtp.exemplo.test',
      password: SETTINGS.password,
    });
    expect(sent[0]?.message.to).toEqual([s.owner.email]);
    failing = true;
    await confirm(s.owner);
    const failed = await s.owner.browser.post<{ error: { code: string } }>(
      '/api/settings/mail/test',
    );
    expect(failed.body.error.code).toBe('mail_failed');
    failing = false;
  });
});

describe('the weekly report by e-mail', () => {
  let reportId: string;
  beforeAll(async () => {
    const made = await env.admin.query<{ id: string }>(
      `INSERT INTO app.weekly_reports (week_start) VALUES (date_trunc('week', now())::date - 7)
       RETURNING id`,
    );
    reportId = made.rows[0]?.id ?? '';
    for (const [list, user] of [
      [s.tarefas, s.ana.id],
      [s.dinheiro, s.owner.id],
    ]) {
      await env.admin.query(
        `INSERT INTO app.weekly_report_lists (report_id, list_id, created, finished, open, overdue)
         VALUES ($1, $2, 5, 3, 4, 1)`,
        [reportId, list],
      );
      await env.admin.query(
        `INSERT INTO app.weekly_report_people (report_id, list_id, user_id, finished, open, overdue)
         VALUES ($1, $2, $3, 3, 4, 1)`,
        [reportId, list, user],
      );
    }
  });
  const send = () =>
    sendReportMail(env.sender.pool, {
      vault: env.sender.vault,
      origin: 'https://cerebro.exemplo.test',
      mailer,
    });

  it('goes to the owners and the extra addresses, once, without the sensitive lists', async () => {
    sent.length = 0;
    expect(await send()).toBe(1);
    const message = sent[0]?.message;
    expect(message?.to).toEqual([s.owner.email, 'gerente@fora.exemplo.test']);
    expect(message?.text).toContain('Operação › Tarefas: 5 / 3 / 4 / 1');
    expect(message?.text).toContain('Ana Souza: 3 / 4 / 1');
    expect(message?.text).not.toContain('Dinheiro');
    expect(message?.text).toContain('https://cerebro.exemplo.test/relatorios');
    expect(await send()).toBe(0);
  });

  it('waits for the next round when the server fails', async () => {
    await env.admin.query('UPDATE app.weekly_reports SET mailed_at = NULL WHERE id = $1', [
      reportId,
    ]);
    failing = true;
    await expect(send()).rejects.toThrow('connection refused');
    failing = false;
    sent.length = 0;
    expect(await send()).toBe(1);
  });

  it('does not go while owners have not asked for it', async () => {
    await env.admin.query('UPDATE app.weekly_reports SET mailed_at = NULL WHERE id = $1', [
      reportId,
    ]);
    await env.admin.query('UPDATE app.mail_settings SET weekly_report = false');
    expect(await send()).toBe(0);
  });
});

describe('the sender service', () => {
  const logged: { level: string; message: string }[] = [];
  const sender = () =>
    startSender(
      {
        pool: env.sender.pool,
        vault: env.sender.vault,
        origin: 'https://cerebro.exemplo.test',
        transport: () => Promise.resolve(201),
        mailer,
        now: () => env.clock.now,
        log: (level, message) => logged.push({ level, message }),
      },
      false,
    );
  beforeAll(async () => {
    await env.admin.query('UPDATE app.mail_settings SET weekly_report = true');
  });

  it('sends the report once even when two rounds overlap, and says so', async () => {
    await env.admin.query('UPDATE app.weekly_reports SET mailed_at = NULL');
    sent.length = 0;
    logged.length = 0;
    const running = sender();
    await Promise.all([running.round(), running.round()]);
    await running.round();
    expect(sent).toHaveLength(1);
    expect(logged).toEqual([{ level: 'info', message: 'weekly report e-mailed' }]);
  });

  it('keeps going when the mail server fails, and tries again on the next round', async () => {
    await env.admin.query('UPDATE app.weekly_reports SET mailed_at = NULL');
    sent.length = 0;
    logged.length = 0;
    const running = sender();
    failing = true;
    await running.round();
    failing = false;
    expect(logged).toEqual([
      {
        level: 'error',
        message: 'the weekly report could not be e-mailed; it will be tried again',
      },
    ]);
    await running.round();
    expect(sent).toHaveLength(1);
    running.stop();
  });
});
