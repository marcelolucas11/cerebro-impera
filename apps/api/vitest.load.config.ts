import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

/** The load test: run on its own (pnpm --filter @cerebro/api load), never with the others. */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['test/load/**/*.load.ts'],
    testTimeout: 600_000,
  },
});
