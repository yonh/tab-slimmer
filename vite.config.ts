import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
export default defineConfig(({ command }) => {
  // The local sibling path is useful only while developing both repositories together.
  // Production bundles point users to the public extension release instead of embedding a workstation path.
  const extRepo = process.env.VT_EXT_REPO || (command === 'serve' ? resolve(here, '../vertical-tabs-wxt') : '');
  return {
    clearScreen: false,
    define: {
      __VT_EXT_REPO__: JSON.stringify(extRepo),
    },
    server: {
      port: 5175,
      strictPort: true,
      watch: { ignored: ['**/src-tauri/**'] },
    },
    preview: { port: 5175, strictPort: true },
    build: {
      target: 'es2022',
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: false,
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts'],
    },
  } as const;
});
