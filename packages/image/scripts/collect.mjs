#!/usr/bin/env node
// Copy the built Alpine image (images/alpine/dist) into this package so it can be
// published to npm. Only files named by manifest.json are copied, each checked
// against the sha256 and size the manifest records. Usage: node collect.mjs [distDir]
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? join(pkgDir, "../../images/alpine/dist"));
const fail = (msg) => {
  console.error(`collect: ${msg}`);
  process.exit(1);
};

const manifestPath = join(dist, "manifest.json");
if (!existsSync(manifestPath)) fail(`${manifestPath} not found; build the image first (bash images/alpine/build.sh)`);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const artifacts = [manifest.kernel, manifest.initrd, manifest.bios?.seabios, manifest.bios?.vgabios];
if (artifacts.some((a) => !a || typeof a.path !== "string")) fail("manifest.json lacks kernel, initrd or bios artifacts");

const own = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const inbash = JSON.parse(readFileSync(join(pkgDir, "../inbash/package.json"), "utf8"));
if (own.version !== inbash.version) fail(`@inbash/image is ${own.version} but inbash is ${inbash.version}; versions must match`);

const names = new Set(own.files);
let total = 0;
for (const a of artifacts) {
  // Artifacts sit next to manifest.json and must be listed in package.json "files".
  if (a.path.includes("/") || a.path.includes("\\") || a.path.startsWith(".")) fail(`unexpected artifact path ${a.path}`);
  if (!names.has(a.path)) fail(`${a.path} is not in package.json "files"`);
  const src = join(dist, a.path);
  if (!existsSync(src)) fail(`${src} not found`);
  const bytes = readFileSync(src);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== a.sha256 || bytes.length !== a.bytes) fail(`${a.path} does not match manifest.json (sha256/bytes)`);
  copyFileSync(src, join(pkgDir, a.path));
  total += bytes.length;
  console.log(`collect: ${a.path} ${bytes.length} bytes`);
}
copyFileSync(manifestPath, join(pkgDir, "manifest.json"));
// The package list the NOTICE refers to (name-version-release, one per line).
const packages = join(dist, "packages.txt");
if (!existsSync(packages)) fail(`${packages} not found`);
copyFileSync(packages, join(pkgDir, "PACKAGES.txt"));
console.log(`collect: ${artifacts.length} artifacts, ${total} bytes, ${statSync(join(pkgDir, "manifest.json")).size} byte manifest`);
