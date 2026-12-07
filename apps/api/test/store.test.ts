import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FileStore } from '../src/files/store.js';

const ID = '0b6f1a52-6c1e-4d4b-9a51-3c2f8e2a1d77';

describe('the file store only ever touches files inside its own folder', () => {
  const roots: string[] = [];
  const store = async (): Promise<{ store: FileStore; root: string }> => {
    const root = await mkdtemp(join(tmpdir(), 'cerebro-store-'));
    roots.push(root);
    return { store: new FileStore(root), root };
  };
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  it('writes and reads a part of a well-formed attachment', async () => {
    const { store: files, root } = await store();
    await files.writePart(ID, 0, Buffer.from('sealed'));
    expect((await files.readPart(ID, 0)).toString()).toBe('sealed');
    expect(await readdir(join(root, ID))).toEqual(['0']);
  });

  it('refuses an attachment id that is not an id', async () => {
    const { store: files } = await store();
    for (const id of ['../escape', `${ID}/..`, ID.toUpperCase(), '', '.']) {
      await expect(files.writePart(id, 0, Buffer.from('x'))).rejects.toThrow(
        'invalid attachment id',
      );
      await expect(files.readPart(id, 0)).rejects.toThrow('invalid attachment id');
    }
  });

  it('refuses a part number that is not a whole number from zero', async () => {
    const { store: files } = await store();
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(files.writePart(ID, n, Buffer.from('x'))).rejects.toThrow('invalid part');
      await expect(files.readPart(ID, n)).rejects.toThrow('invalid part');
    }
  });
});
