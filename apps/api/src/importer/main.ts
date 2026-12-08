import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parsePublicOrigin } from '../config.js';
import { Cerebro } from './cerebro.js';
import { ClickUp } from './clickup.js';
import { fetchHttp } from './http.js';
import {
  compare,
  importItems,
  importStructure,
  printable,
  type ImportContext,
  type Report,
} from './run.js';
import { ImportState } from './state.js';

/*
 * `cerebro-api import-clickup …`, run by the maintainer on the server (D97):
 *
 *   spaces                       the workspaces and spaces the token sees
 *   structure <space> [--dry-run]  space, folders, lists, stages and fields
 *   items <space> [--dry-run]      items, values, people, checklists, comments, attachments
 *   check <space>                tasks in ClickUp and items in the Cérebro, list by list
 *
 * The ClickUp token and the owner's password and code are typed when asked
 * and never kept. Nothing passes through any other machine.
 */

const USAGE = `uso: cerebro-api import-clickup <spaces | structure <espaço> | items <espaço> | check <espaço>> [--dry-run]
`;

/** Asks on the terminal; what is hidden is not shown as it is typed. */
async function ask(question: string, hidden = false): Promise<string> {
  const input = process.stdin;
  if (!hidden || !input.isTTY) {
    const lines = createInterface({ input, output: process.stdout, terminal: input.isTTY });
    try {
      return (await lines.question(question)).trim();
    } finally {
      lines.close();
    }
  }
  process.stdout.write(question);
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let typed = '';
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          finish();
          resolve(typed.trim());
          return;
        }
        if (char === '\u0003') {
          finish();
          reject(new Error('cancelado'));
          return;
        }
        if (char === '\u007f' || char === '\b') typed = typed.slice(0, -1);
        else typed += char;
      }
    };
    const finish = (): void => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
    };
    input.on('data', onData);
  });
}

function save(dir: string, name: string, report: Report): string {
  const file = join(dir, `relatorio-${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  writeFileSync(file, report.text(), { mode: 0o600 });
  return file;
}

export async function runImport(args: readonly string[]): Promise<void> {
  const [command, spaceId, ...rest] = args;
  const dry = rest.includes('--dry-run');
  if (
    command === undefined ||
    !['spaces', 'structure', 'items', 'check'].includes(command) ||
    (command !== 'spaces' && (spaceId === undefined || !/^[0-9A-Za-z_-]{1,40}$/.test(spaceId))) ||
    rest.some((flag) => flag !== '--dry-run')
  ) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  const env = process.env;
  const dir = env.CEREBRO_IMPORT_DIR ?? '/opt/cerebro/import';
  const timeZone = env.TZ ?? 'UTC';
  const say = (line: string): void => {
    process.stdout.write(`${printable(line)}\n`);
  };

  const token = await ask('Token do ClickUp (não aparece nem fica guardado): ', true);
  const clickup = new ClickUp({ http: fetchHttp, token });

  if (command === 'spaces') {
    for (const team of await clickup.teams()) {
      say(`Workspace "${team.name}" (${team.id})`);
      for (const space of await clickup.spaces(team.id)) {
        say(`  espaço ${space.id}: ${space.name}`);
      }
    }
    return;
  }

  const state = new ImportState(dir);
  let cerebro: Cerebro | null = null;
  if (!dry || command === 'check') {
    const raw = env.CEREBRO_PUBLIC_ORIGIN;
    if (raw === undefined || raw === '') throw new Error('missing CEREBRO_PUBLIC_ORIGIN');
    const origin = parsePublicOrigin(
      raw,
      env.CEREBRO_ENV === 'development' ? 'development' : 'production',
    );
    cerebro = new Cerebro({
      http: fetchHttp,
      base: env.CEREBRO_IMPORT_API ?? 'http://api:3000',
      origin,
      device: state.device,
    });
    say('Entre no Cérebro como um Dono.');
    const email = await ask('E-mail: ');
    const password = await ask('Senha: ', true);
    const result = await cerebro.signIn({
      email,
      password,
      code: () => ask('Código do autenticador: '),
    });
    state.device = cerebro.device;
    if (result === 'device_pending') {
      say(
        'Este aparelho precisa ser aprovado. No Cérebro, abra a página Aparelhos, aprove o pedido ' +
          'desta importação e rode o mesmo comando de novo.',
      );
      process.exitCode = 3;
      return;
    }
  }

  const context: ImportContext = { clickup, cerebro, state, timeZone, say };
  try {
    const report =
      command === 'structure'
        ? await importStructure(context, spaceId ?? '')
        : command === 'items'
          ? await importItems(context, spaceId ?? '')
          : await compare(context, spaceId ?? '');
    say('');
    process.stdout.write(report.text());
    say(`Relatório guardado em ${save(dir, `${command}-${spaceId ?? ''}`, report)}`);
    say(
      `Pedidos: ${String(clickup.requests)} ao ClickUp, ${String(cerebro?.requests ?? 0)} ao Cérebro.`,
    );
  } finally {
    await cerebro?.signOut();
  }
}
