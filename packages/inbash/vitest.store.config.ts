import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "store",
    environment: "node",
    include: ["test/store/**/*.test.ts"],
  },
});
