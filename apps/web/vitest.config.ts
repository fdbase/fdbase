import { defineConfig } from 'vitest/config';

const apiClientEntry = new URL('../../packages/api-client/src/index.ts', import.meta.url).pathname;
const uiBridgeEntry = new URL('../../packages/ui-bridge/src/index.ts', import.meta.url).pathname;

export default defineConfig({
  resolve: {
    alias: {
      '@fdbase/api-client': apiClientEntry,
      '@fdbase/ui-bridge': uiBridgeEntry,
    },
  },
  test: {
    include: ['src/**/*.test.tsx', '../../packages/ui-bridge/src/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**', 'dist/**'],
  },
});
