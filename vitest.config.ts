import { defineConfig } from "vitest/config";

// Engine unit suite. The Docker reference-provider contract test under
// test/sandbox/ needs a Docker daemon and runs separately via
// `npm run test:docker` (test/sandbox/vitest.docker.config.ts), so it is
// excluded here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/sandbox/**", "node_modules/**", "dist/**"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
