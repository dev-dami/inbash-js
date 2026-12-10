import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The pnpm workspace root, so Turbopack can follow the `inbash` workspace symlink.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** @type {import("next").NextConfig} */
export default {
  turbopack: { root },
  outputFileTracingRoot: root,
};
