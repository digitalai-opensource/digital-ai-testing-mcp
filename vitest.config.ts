import { defineConfig } from 'vitest/config';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Two projects, one convention:
//  - offline  tests/**/*.test.ts except tests/api — unit and handler tests against stub servers; no .env, runs in CI
//  - api      tests/api/*.test.ts — integration tests against the live tenant through tests/helpers/test-client.ts;
//             needs a populated .env and is local-only
// `npm test` runs both (needs .env); `npm run test:offline` / `npm run test:api` pick one.
// tests/live/*.live.ts (vitest.live.config.ts) are the separate pre-release behaviour probes.
// The local credential store (src/utils/credential-store.ts) is off for every test: a developer's own profiles.json
// must never change what a test sees. Store tests point MCP_CREDENTIAL_STORE_DIR at a temp folder and turn it on.
// TZ=UTC: report recipes use the machine's local days; tests that need another zone set process.env.TZ themselves.
const shared = { environment: 'node' as const, testTimeout: 30000, hookTimeout: 30000, env: { MCP_CREDENTIAL_STORE: 'off', MCP_FRAMEWORK_CHOICE: 'trust-caller', TZ: 'UTC', MCP_EXPLORATION_DIR: join(tmpdir(), 'digital-ai-testing-explorations-vitest') } };

export default defineConfig({
  test: {
    ...shared,
    projects: [
      { test: { ...shared, name: 'offline', include: ['tests/**/*.test.ts'], exclude: ['tests/api/**', '**/node_modules/**'] } },
      { test: { ...shared, name: 'api', include: ['tests/api/**/*.test.ts'] } },
    ],
  },
});
