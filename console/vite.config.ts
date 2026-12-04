import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The SPA lives in web/, builds to dist/web, and is served by server/index.js.
export default defineConfig({
  root: 'web',
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    target: 'es2020',
    cssCodeSplit: false,
    reportCompressedSize: true,
  },
  server: { proxy: { '/api': 'http://localhost:8088', '/healthz': 'http://localhost:8088' } },
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['test/**/*.test.{js,ts}'],
    environment: 'node',
  },
});
