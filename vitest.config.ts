import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Several tests spawn real processes (bash, node); a busy machine needs more than the 5 s default.
    testTimeout: 30_000,
  },
});
