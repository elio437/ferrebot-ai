import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.qdrant.js'],
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
