import { defineConfig } from "vitest/config";

// Standalone vitest config for the Docker reference-provider contract suite.
//
// The repo-root vitest.config.ts wires a globalSetup that brings up local
// Supabase for the turn-route E2E harness. The Docker suite needs none of
// that — it only needs a Docker daemon — so it runs under this lean config to
// avoid spinning Supabase up/down for a sandbox test. CI can invoke it via
// `npm run test:docker`.

export default defineConfig({
  test: {
    include: ["test/sandbox/docker.test.ts"],
    // Real container lifecycle + an apt install in the parity test. Generous
    // ceilings; the suite skips entirely if Docker is unavailable.
    testTimeout: 360_000,
    hookTimeout: 120_000,
  },
});
