#!/usr/bin/env node
/**
 * check:apis — every name a docs code block imports from "@dev-dami/inbash",
 * "@dev-dami/inbash/command" or "@dev-dami/inbash-react" must be exported by that package's entry.
 *
 * Reads the ```ts / ```tsx blocks in docs/content/**\/*.mdx, collects their
 * `import { ... } from "<pkg>"` statements (type-only imports included) and
 * compares each imported name against the `export` statements of the entry
 * file. Exits 1 and lists every miss.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const docs = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(docs, "..");

const ENTRIES = {
  "@dev-dami/inbash": "packages/inbash/src/index.ts",
  "@dev-dami/inbash/command": "packages/inbash/src/core/command.ts",
  "@dev-dami/inbash/server": "packages/inbash/src/server/index.ts",
  "@dev-dami/inbash/testing": "packages/inbash/src/testing/index.ts",
  "@dev-dami/inbash-react": "packages/react/src/index.ts",
};

/** Names exported by one entry file: `export { a, b as c } from`, `export type { ... }`, declarations. */
function exportsOf(file) {
  const src = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const words = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      const name = (words[1] ?? words[0]).trim();
      if (name) names.add(name);
    }
  }
  for (const m of src.matchAll(/export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  return names;
}

function mdxFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? mdxFiles(join(dir, d.name)) : d.name.endsWith(".mdx") ? [join(dir, d.name)] : [],
  );
}

const exported = Object.fromEntries(Object.entries(ENTRIES).map(([pkg, file]) => [pkg, exportsOf(file)]));
const misses = [];
const unmapped = [];
let blocks = 0;
let checked = 0;

// README samples are checked too: they are what a package page shows first.
const readmes = ["README.md", "packages/inbash/README.md", "packages/react/README.md"].map((f) => join(root, f));

for (const file of [...mdxFiles(join(docs, "content")), ...readmes]) {
  const text = readFileSync(file, "utf8");
  for (const block of text.matchAll(/^```(?:ts|tsx)\b[^\n]*\n([\s\S]*?)^```/gm)) {
    blocks += 1;
    for (const imp of block[1].matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
      const pkg = imp[2];
      if (!(pkg in exported)) {
        if (/^@dev-dami\//.test(pkg)) unmapped.push(`${relative(root, file)}: import from "${pkg}" has no entry in ENTRIES`);
        continue;
      }
      for (const part of imp[1].split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (!name) continue;
        checked += 1;
        if (!exported[pkg].has(name)) misses.push(`${relative(root, file)}: "${name}" is not exported by ${pkg} (${ENTRIES[pkg]})`);
      }
    }
  }
}

if (unmapped.length > 0) {
  console.error(`check:apis: ${unmapped.length} import(s) from an unmapped @dev-dami/* specifier\n${unmapped.join("\n")}`);
  process.exit(1);
}
if (misses.length > 0) {
  console.error(`check:apis: ${misses.length} unknown import(s)\n${misses.join("\n")}`);
  process.exit(1);
}
console.log(`check:apis: ${checked} imported names in ${blocks} ts blocks, all exported`);
