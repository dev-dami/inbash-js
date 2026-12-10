import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "assemble",
    environment: "node",
    include: ["test/assemble/**/*.test.ts"],
  },
});
