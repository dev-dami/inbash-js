// Tree-shaking proof for the built `inbash` package (run `pnpm build` first).
// Bundles `import { sh }` from `@dev-dami/inbash/command` and from `inbash` with the
// rolldown that tsdown ships, then checks that the command-only bundle pulls in
// no v86 or SQLite code and prints both sizes.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages/inbash/dist");
if (!existsSync(join(dist, "index.js"))) {
  console.error("treeshake: packages/inbash/dist is missing; run `pnpm build` first.");
  process.exit(1);
}

// rolldown is tsdown's dependency, not a root one: resolve it from tsdown.
const fromRoot = createRequire(join(root, "package.json"));
const fromTsdown = createRequire(fromRoot.resolve("tsdown/package.json"));
const { rolldown } = await import(pathToFileURL(fromTsdown.resolve("rolldown")).href);

// Resolve `inbash` the way a consumer would, through the package's exports.
const alias = {
  "@dev-dami/inbash/command": join(dist, "command.js"),
  "@dev-dami/inbash": join(dist, "index.js"),
};
// The runtime's own dependencies stay external, as in a consumer's bundle; an
// import of them surviving tree-shaking shows up as its specifier in the output.
const external = [/^v86/, /^@sqlite\.org\//, /^croner/, /^node:/];
const banned = ["v86", "sqlite"];

const work = await mkdtemp(join(tmpdir(), "inbash-treeshake-"));
const useSh = (spec) => `import { sh } from "${spec}";\nconsole.log(sh\`echo \${"hi"}\`);\n`;
async function bundle(name, specifier, source = useSh(specifier)) {
  const input = join(work, `${name}.js`);
  await writeFile(input, source);
  const build = await rolldown({ input, external, resolve: { alias }, logLevel: "silent" });
  const { output } = await build.generate({ format: "esm", minify: true });
  await build.close();
  const code = output.filter((o) => o.type === "chunk").map((o) => o.code).join("\n");
  return { name, specifier, code, bytes: Buffer.byteLength(code) };
}

try {
  const command = await bundle("command", "@dev-dami/inbash/command");
  const full = await bundle("full", "@dev-dami/inbash");
  // Reference point: everything `inbash` exports, nothing shaken away.
  const all = await bundle("all", "@dev-dami/inbash", `import * as m from "@dev-dami/inbash";\nconsole.log(m);\n`);
  all.specifier = "inbash (all)";
  for (const r of [command, full, all]) {
    const hits = banned.filter((s) => r.code.toLowerCase().includes(s));
    console.log(`${r.specifier.padEnd(15)} ${String(r.bytes).padStart(7)} B minified  mentions: ${hits.join(", ") || "none"}`);
  }
  const leaks = banned.filter((s) => command.code.toLowerCase().includes(s));
  if (leaks.length > 0) {
    console.error(`treeshake: FAIL, @dev-dami/inbash/command bundle mentions ${leaks.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("treeshake: PASS, @dev-dami/inbash/command bundle has no v86/sqlite");
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
