import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const apiClientEntry = new URL('../../packages/api-client/src/index.ts', import.meta.url).pathname;
const uiBridgeEntry = new URL('../../packages/ui-bridge/src/index.ts', import.meta.url).pathname;

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const webPort = Number(env.VITE_PORT || 5173);
  const apiTarget = env.VITE_API_TARGET || 'http://127.0.0.1:8080';

  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@fdbase/api-client': apiClientEntry,
        '@fdbase/ui-bridge': uiBridgeEntry,
      },
    },
    server: {
      port: Number.isFinite(webPort) && webPort > 0 ? webPort : 5173,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/healthz': {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: false,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              },
              {
                name: 'vendor-base-ui',
                test: /[\\/]node_modules[\\/]@base-ui[\\/]/,
              },
              {
                name: 'vendor-icons',
                test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              },
            ],
          },
        },
      },
    },
  };
});
