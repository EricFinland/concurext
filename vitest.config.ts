import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Isolate git from the developer's machine (enclosing repos, global config).
    setupFiles: ["src/testing/git-env.ts", "src/testing/home-env.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
