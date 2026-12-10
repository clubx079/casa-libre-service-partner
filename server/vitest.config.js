import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { env: { DATA_DIR: './data-test' }, testTimeout: 20000 } });
