import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "exec",
    environment: "node",
    include: ["test/exec/**/*.test.ts"],
    exclude: ["test/exec/**/*.real.test.ts"],
  },
});
