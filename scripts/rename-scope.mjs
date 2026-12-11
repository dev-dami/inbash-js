#!/usr/bin/env node
// Rewrites the old package specifiers to the scoped names GitHub Packages requires:
//   inbash          -> @dev-dami/inbash          (also inbash/command, inbash/server, inbash/testing)
//   @inbash/react   -> @dev-dami/inbash-react
// It only touches JS package specifiers in tracked text files. The guest CLI `inbash`
// (inbash fetch, inbash store), the ~/.cache/inbash dir, the `inbash-source` export
// condition and prose that names the CLI are left alone. Idempotent: safe to re-run
// after merging a branch that still uses the old names.
// Usage: node scripts/rename-scope.mjs [--check]   (--check exits 1 if anything would change)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

const SKIP_FILE = /^(pnpm-lock\.yaml|scripts\/rename-scope\.mjs|images\/|LICENSE$)|\.(png|jpe?g|gif|webp|ico|woff2?|wasm|bin|iso|gz|zip|svg)$/;
// Lines naming the CLI, a cache/OPFS dir, a label or a package.json keyword: never specifiers.
const SKIP_LINE = /\.cache|getDirectoryHandle|\["inbash", scope|argv\("inbash"|aria-label=|^\s*"inbash",?\s*$/;

const RULES = [
  [/@inbash\/react(?![\w-])/g, "@dev-dami/inbash-react"],
  [/(?<=["'])inbash(?=(?:\/(?:command|server|testing))?["'])/g, "@dev-dami/inbash"],
  [/(?<![\w@/.-])inbash(?=\/(?:command|server|testing)(?![\w-]))/g, "@dev-dami/inbash"],
  [/(?<=--filter )inbash(?![\w/-])/g, "@dev-dami/inbash"],
  [/\/\^inbash\\\//g, "/^@dev-dami\\/inbash\\/"],
];

// Bare or quoted object keys named exactly `inbash`, only in files that map package specifiers.
const SPECIFIER_MAPS = /^(docs\/scripts\/check-apis\.mjs)$/;
const KEY_RULE = [/^(\s*)(?:"inbash"|'inbash'|inbash)(\s*:)/, '$1"@dev-dami/inbash"$2'];

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
let changed = 0;
for (const f of files) {
  if (SKIP_FILE.test(f)) continue;
  let text;
  try {
    const buf = readFileSync(join(root, f));
    if (buf.includes(0)) continue;
    text = buf.toString("utf8");
  } catch {
    continue; // deleted in the working tree
  }
  const out = text
    .split("\n")
    .map((line) => (SKIP_LINE.test(line) ? line : (SPECIFIER_MAPS.test(f) ? [...RULES, KEY_RULE] : RULES).reduce((l, [re, to]) => l.replace(re, to), line)))
    .join("\n");
  if (out === text) continue;
  changed++;
  console.log(`${check ? "would rewrite" : "rewrote"} ${f}`);
  if (!check) writeFileSync(join(root, f), out);
}
console.log(`${changed} file(s) ${check ? "need" : "had"} changes`);
if (check && changed) process.exit(1);
