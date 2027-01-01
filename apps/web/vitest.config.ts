import { defineConfig } from 'vitest/config';

const apiClientEntry = new URL('../../packages/api-client/src/index.ts', import.meta.url).pathname;

export default defineConfig({
  resolve: {
    alias: {
      '@fdbase/api-client': apiClientEntry,
    },
  },
  test: {
    include: ['src/**/*.test.tsx'],
    exclude: ['e2e/**', 'node_modules/**', 'dist/**'],
  },
});
