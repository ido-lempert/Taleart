import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/apps/scale-suite',
  test: {
    name: 'scale-suite',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.mjs'],
    // Real processes on real ports: one spec file at a time, each with its own database and bucket prefix.
    fileParallelism: false,
    globalSetup: ['src/global-setup.mjs'],
    testTimeout: 240_000,
    hookTimeout: 240_000,
    reporters: ['default'],
  },
}));
