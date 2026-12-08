import pg from 'pg';
import { parsePublicOrigin } from '../config.js';
import type { Vault } from '../crypto/vault.js';
import { sendReportMail, smtpMailer, type Mailer } from '../modules/mail.js';
import { httpTransport, sendPushes, type PushTransport } from '../modules/push.js';
import { readSenderSecrets } from '../secrets.js';

/*
 * The sender (D96): a service with no port, that only sends. Every half a
 * minute, the notices waiting for a phone; every ten minutes, the week's report
 * by e-mail, if there is one to go. It connects as `cerebro_sender`, which can
 * call only the five routines of these two jobs, and holds only their two keys.
 */

export const PUSH_EVERY_MS = 30 * 1000;
export const MAIL_EVERY_MS = 10 * 60 * 1000;

export interface SenderOptions {
  pool: pg.Pool;
  vault: Vault;
  origin: string;
  transport: PushTransport;
  mailer: Mailer;
  now: () => number;
  log: (level: 'info' | 'error', message: string, detail?: Record<string, unknown>) => void;
}

export interface Sender {
  /** One round of each job, as the timers would run it; resolves when both are done. */
  round(): Promise<void>;
  stop(): void;
}

/** Runs a job only if its previous round has finished. */
function oneAtATime(job: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    running ??= job().finally(() => {
      running = null;
    });
    return running;
  };
}

export function startSender(options: SenderOptions, timers = true): Sender {
  const push = oneAtATime(async () => {
    try {
      const sent = await sendPushes(options.pool, {
        vault: options.vault,
        origin: options.origin,
        now: options.now(),
        transport: options.transport,
      });
      if (sent > 0) options.log('info', 'notices sent to phones', { sent });
    } catch (error) {
      options.log('error', 'notices to phones failed; they will be tried again', {
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  });
  const mail = oneAtATime(async () => {
    try {
      const mailed = await sendReportMail(options.pool, {
        vault: options.vault,
        origin: options.origin,
        mailer: options.mailer,
      });
      if (mailed > 0) options.log('info', 'weekly report e-mailed');
    } catch (error) {
      options.log('error', 'the weekly report could not be e-mailed; it will be tried again', {
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  });
  const round = async (): Promise<void> => {
    await Promise.all([push(), mail()]);
  };
  const handles: NodeJS.Timeout[] = [];
  if (timers) {
    void round();
    handles.push(
      setInterval(() => void push(), PUSH_EVERY_MS),
      setInterval(() => void mail(), MAIL_EVERY_MS),
    );
  }
  return {
    round,
    stop() {
      for (const handle of handles) clearInterval(handle);
    },
  };
}

function say(level: 'info' | 'error', message: string, detail: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, time: Date.now(), msg: message, ...detail });
  (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
}

/** Starts the sender from its environment and its own folder of secrets. */
export async function serveSender(): Promise<void> {
  const env = process.env;
  const mode = env.CEREBRO_ENV ?? 'production';
  if (mode !== 'production' && mode !== 'development') {
    throw new Error('CEREBRO_ENV must be "production" or "development"');
  }
  const raw = env.CEREBRO_PUBLIC_ORIGIN;
  if (raw === undefined || raw === '') throw new Error('missing CEREBRO_PUBLIC_ORIGIN');
  const origin = parsePublicOrigin(raw, mode);
  const host = env.CEREBRO_DB_HOST;
  if (host === undefined || host === '') throw new Error('missing CEREBRO_DB_HOST');
  const dbPort = Number(env.CEREBRO_DB_PORT ?? '5432');
  if (!Number.isInteger(dbPort)) throw new Error('invalid port');
  const secrets = readSenderSecrets(env.CEREBRO_SENDER_CONFIG_DIR ?? '/opt/cerebro/sender-config');

  const pool = new pg.Pool({
    host,
    port: dbPort,
    database: env.CEREBRO_DB_NAME ?? 'cerebro',
    user: 'cerebro_sender',
    password: secrets.dbPassword,
    max: 3,
    statement_timeout: 15_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 30_000,
    application_name: 'cerebro-sender',
  });
  // Fails here, and the service restarts, if the database or the password is wrong.
  await pool.query('SELECT 1');
  const sender = startSender({
    pool,
    vault: secrets.vault,
    origin,
    transport: httpTransport,
    mailer: smtpMailer,
    now: () => Date.now(),
    log: say,
  });
  say('info', 'sender started');

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      sender.stop();
      resolve();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
  await pool.end();
}
