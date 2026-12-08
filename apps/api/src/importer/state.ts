import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * What the importer remembers between runs, on the server only: which ClickUp
 * object became which Cérebro object (ids only, no content), and the cookie of
 * the device the import signs in from. Written after every object, so a run
 * that stops halfway picks up where it was, and nothing is created twice.
 */

interface Saved {
  version: 1;
  /** The device cookie: useless without the password and a code, but kept private. */
  device?: string;
  ids: Record<string, string>;
}

export class ImportState {
  readonly #file: string;
  #saved: Saved;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#file = join(dir, 'estado.json');
    try {
      const parsed = JSON.parse(readFileSync(this.#file, 'utf8')) as Partial<Saved>;
      const ids: unknown = parsed.ids;
      if (parsed.version !== 1 || typeof ids !== 'object' || ids === null || Array.isArray(ids)) {
        throw new Error('format');
      }
      this.#saved = {
        version: 1,
        ids: ids as Record<string, string>,
        ...(typeof parsed.device === 'string' ? { device: parsed.device } : {}),
      };
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') {
        throw new Error(`${this.#file} não pôde ser lido; não continue sem conferir esse arquivo`, {
          cause: error,
        });
      }
      this.#saved = { version: 1, ids: {} };
    }
  }

  get(key: string): string | undefined {
    return this.#saved.ids[key];
  }

  set(key: string, id: string): void {
    this.#saved.ids[key] = id;
    this.#write();
  }

  get device(): string | undefined {
    return this.#saved.device;
  }

  set device(value: string | undefined) {
    if (value === undefined) delete this.#saved.device;
    else this.#saved.device = value;
    this.#write();
  }

  /** How many ClickUp objects of a kind were already brought over. */
  count(prefix: string): number {
    return Object.keys(this.#saved.ids).filter((key) => key.startsWith(`${prefix}:`)).length;
  }

  #write(): void {
    const temporary = `${this.#file}.novo`;
    writeFileSync(temporary, JSON.stringify(this.#saved), { mode: 0o600 });
    renameSync(temporary, this.#file);
  }
}
