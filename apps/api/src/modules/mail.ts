import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createTransport } from 'nodemailer';
import type pg from 'pg';
import { requireOwner, requireStepUp, type Actor } from '../actor.js';
import type { Vault } from '../crypto/vault.js';
import { inTransaction, one, rows, run, sql, type Tx } from '../db.js';
import { badRequest } from '../http/errors.js';

/*
 * The weekly report by e-mail (D95). Owners set the company's mail server and who
 * else gets it; the password is sealed here, with the instance key, before it is
 * stored, and never shown again. The report goes to the active owners and to those
 * extra addresses, once a week, with only the lists that are not sensitive.
 */

export interface SmtpOptions {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  password: string | null;
}

export interface MailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

/** Sends one message through the given server. */
export type Mailer = (server: SmtpOptions, message: MailMessage) => Promise<void>;

const INTERNAL_SUFFIXES = /\.(local|internal|localhost|lan|home|corp)$/i;

/**
 * A name a mail server out there can have: with a dot, not an address, not a name that
 * only means something inside this network (D98). The database holds the same rule.
 */
export function isMailHostName(host: string): boolean {
  return (
    /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(host) &&
    !/^[0-9.]+$/.test(host) &&
    !['localhost', 'localhost.localdomain'].includes(host.toLowerCase()) &&
    !INTERNAL_SUFFIXES.test(host)
  );
}

/** Addresses no mail server of the company is at: this machine, this network, nowhere. */
const INTERNAL = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  INTERNAL.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['2001:db8::', 32],
] as const) {
  INTERNAL.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  // An IPv4 address written as IPv6 (::ffff:10.0.0.1) is checked against the IPv4 rules too.
  if (family === 6) return !INTERNAL.check(address, 'ipv6');
  return !INTERNAL.check(address, 'ipv4');
}

type Resolve = (host: string) => Promise<{ address: string }[]>;
const resolveAll: Resolve = (host) => lookup(host, { all: true, order: 'verbatim' });

/**
 * Where to connect for a mail server: its name resolved once, refused if any address it
 * gives is internal. The connection then goes to that address, with the name for TLS, so
 * a second answer from the DNS cannot point it somewhere else.
 */
export async function mailServerAddress(
  host: string,
  resolve: Resolve = resolveAll,
): Promise<string> {
  if (!isMailHostName(host)) throw new Error('not a mail server name');
  const found = await resolve(host);
  const first = found[0];
  if (first === undefined || found.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error('the mail server name points inside this network');
  }
  return first.address;
}

export const smtpMailer: Mailer = async (server, message) => {
  const address = await mailServerAddress(server.host);
  const transport = createTransport({
    host: address,
    port: server.port,
    secure: server.security === 'tls',
    requireTLS: server.security === 'starttls',
    ...(server.username === ''
      ? {}
      : { auth: { user: server.username, pass: server.password ?? '' } }),
    // The certificate is checked against the name, not the address.
    tls: { minVersion: 'TLSv1.2', servername: server.host },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    await transport.sendMail({
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
    });
  } finally {
    transport.close();
  }
};

export interface MailSettingsView {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  hasPassword: boolean;
  fromAddress: string;
  extraRecipients: string[];
  weeklyReport: boolean;
}

const PURPOSE = 'mail-password';
/**
 * The password is sealed for one server and one account: opened for any other, it fails,
 * so it never goes to a server it was not given for (D98).
 */
const context = (server: { host: string; port: number; username: string }): string =>
  `smtp:${server.host.toLowerCase()}:${String(server.port)}:${server.username}`;

export async function mailSettings(tx: Tx, actor: Actor): Promise<MailSettingsView | null> {
  requireOwner(actor);
  const row = await one<{
    host: string;
    port: number;
    security: 'tls' | 'starttls';
    username: string;
    has_password: boolean;
    from_address: string;
    extra_recipients: string[];
    weekly_report: boolean;
  }>(
    tx,
    sql`SELECT host, port, security, username, has_password, from_address, extra_recipients,
               weekly_report
        FROM app.mail_settings`,
  );
  if (!row) return null;
  return {
    host: row.host,
    port: row.port,
    security: row.security,
    username: row.username,
    hasPassword: row.has_password,
    fromAddress: row.from_address,
    extraRecipients: row.extra_recipients,
    weeklyReport: row.weekly_report,
  };
}

export async function setMailSettings(
  tx: Tx,
  actor: Actor,
  vault: Vault,
  body: Omit<MailSettingsView, 'hasPassword'> & { password?: string | undefined },
): Promise<MailSettingsView | null> {
  requireOwner(actor);
  requireStepUp(actor);
  const sealed =
    body.password === undefined || body.password === ''
      ? null
      : vault.seal(PURPOSE, context(body), Buffer.from(body.password, 'utf8'));
  await run(
    tx,
    sql`SELECT app.set_mail_settings(${body.host}, ${body.port}, ${body.security},
                                     ${body.username}, ${sealed}, ${body.fromAddress},
                                     ${body.extraRecipients}, ${body.weeklyReport})`,
  );
  return mailSettings(tx, actor);
}

const unseal = (
  vault: Vault,
  server: { host: string; port: number; username: string },
  sealed: Buffer | null,
): string | null =>
  sealed === null ? null : vault.open(PURPOSE, context(server), sealed).toString('utf8');

/** A test message to the owner asking, with a recent code. */
export async function sendTestMail(
  tx: Tx,
  actor: Actor,
  vault: Vault,
  mailer: Mailer,
): Promise<void> {
  requireOwner(actor);
  requireStepUp(actor);
  const row = await one<{
    host: string;
    port: number;
    security: 'tls' | 'starttls';
    username: string;
    password_sealed: Buffer | null;
    from_address: string;
    recipient: string;
  }>(tx, sql`SELECT * FROM app.mail_transport_for_test()`);
  if (!row) throw badRequest('mail_not_set');
  try {
    await mailer(
      {
        host: row.host,
        port: row.port,
        security: row.security,
        username: row.username,
        password: unseal(vault, row, row.password_sealed),
      },
      {
        from: row.from_address,
        to: [row.recipient],
        subject: 'Teste do envio de e-mail',
        text: 'O servidor de e-mail está configurado: o relatório semanal vai sair por aqui.\n',
      },
    );
  } catch {
    // What the mail server said stays in the server's log, never in the page.
    throw badRequest('mail_failed');
  }
}

interface Row {
  kind: 'list' | 'person';
  name: string | null;
  created: number;
  finished: number;
  open: number;
  overdue: number;
}

export function reportText(weekStart: string, origin: string, lines: Row[]): string {
  const lists = lines.filter((line) => line.kind === 'list');
  const people = lines.filter((line) => line.kind === 'person');
  const sum = (key: 'created' | 'finished' | 'open' | 'overdue'): number =>
    lists.reduce((total, line) => total + line[key], 0);
  const out = [
    `Relatório da semana que começou em ${weekStart.split('-').reverse().join('/')}`,
    '',
    `Entraram ${String(sum('created'))} itens, ${String(sum('finished'))} foram concluídos;` +
      ` ${String(sum('open'))} estão abertos, ${String(sum('overdue'))} deles atrasados.`,
    '',
    'Por lista (entraram / concluídos / abertos / atrasados):',
    ...lists.map(
      (line) =>
        `- ${line.name ?? ''}: ${String(line.created)} / ${String(line.finished)} / ` +
        `${String(line.open)} / ${String(line.overdue)}`,
    ),
    '',
    'Por pessoa (concluídos / abertos / atrasados):',
    ...people.map(
      (line) =>
        `- ${line.name ?? ''}: ${String(line.finished)} / ${String(line.open)} / ${String(line.overdue)}`,
    ),
    '',
    'Listas sensíveis ficam fora do e-mail; o relatório completo está no aplicativo:',
    `${origin}/relatorios`,
    '',
  ];
  return out.join('\n');
}

/** The routine: sends the week's report once; a failure waits for the next round. */
export async function sendReportMail(
  pool: pg.Pool,
  options: { vault: Vault; origin: string; mailer: Mailer },
): Promise<number> {
  const taken = await inTransaction(pool, (tx) =>
    one<{
      report_id: string;
      week_start: string;
      recipients: string[];
      host: string;
      port: number;
      security: 'tls' | 'starttls';
      username: string;
      password_sealed: Buffer | null;
      from_address: string;
    }>(
      tx,
      sql`SELECT report_id, week_start::text AS week_start, recipients, host, port, security,
                 username, password_sealed, from_address
          FROM app.take_report_mail()`,
    ),
  );
  if (!taken) return 0;
  try {
    const lines = await inTransaction(pool, (tx) =>
      rows<Row>(tx, sql`SELECT * FROM app.report_for_mail(${taken.report_id})`),
    );
    const weekStart = taken.week_start;
    await options.mailer(
      {
        host: taken.host,
        port: taken.port,
        security: taken.security,
        username: taken.username,
        password: unseal(options.vault, taken, taken.password_sealed),
      },
      {
        from: taken.from_address,
        to: taken.recipients,
        subject: `Relatório semanal: ${weekStart.split('-').reverse().join('/')}`,
        text: reportText(weekStart, options.origin, lines),
      },
    );
    return 1;
  } catch (error) {
    await inTransaction(pool, (tx) =>
      run(tx, sql`SELECT app.report_mail_failed(${taken.report_id})`),
    );
    throw error;
  }
}
