import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "cron",
    environment: "node",
    include: ["test/cron/**/*.test.ts"],
  },
});
