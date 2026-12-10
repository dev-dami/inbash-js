import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "kernel",
          include: ["test/kernel/**/*.test.ts"],
          environment: "node",
          // Each file boots one real v86 machine (~10 s, ~0.5 GB RSS); keep files serial.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
      {
        test: {
          name: "exec-real",
          include: ["test/exec/**/*.real.test.ts"],
          environment: "node",
          // One real v86 boot per file; serial.
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
