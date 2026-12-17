import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Existing two-vendor fixtures must never discover real Antigravity data.
    env: { GEMINI_HOME: join(tmpdir(), `recall-no-gemini-${process.pid}`) },
  },
});
