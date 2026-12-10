import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  test: {
    include: ["tests/integration/**/*.integration.ts"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
  },
});
