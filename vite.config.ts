import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  base: '/',
  resolve: {
    conditions: ['browser', 'module', 'import', 'default'],
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      treeshake: {
        moduleSideEffects(id) {
          if (
            id.includes('@defuse-protocol/one-click-sdk-typescript') ||
            id.includes('axios') ||
            id.includes('form-data')
          ) {
            return false;
          }
          return true;
        },
      },
      input: {
        main: resolve(rootDir, 'index.html'),
        partner: resolve(rootDir, 'partner/index.html'),
      },
    },
  },
});
