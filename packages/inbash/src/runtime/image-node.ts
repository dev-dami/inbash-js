/**
 * Image loading for boot(): URL sources go to resolveImage; Node also reads a
 * build.sh dist directory (`{ dir }`, INBASH_IMAGE, ~/.cache). `node:fs` is imported
 * through `opaqueImport` (runtime-built specifier) so browser bundles never see it.
 */
import { opaqueImport } from "../kernel/driver.ts";
import { DEFAULT_IMAGE_MANIFEST, resolveImage, type Artifact, type ImageManifest, type ImageSource, type ResolvedImage, type ResolveImageOptions } from "../rootfs/image.ts";

interface NodeFs {
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly readdir: (path: string) => Promise<string[]>;
  readonly stat: (path: string) => Promise<{ readonly mtimeMs: number }>;
}

const nodeFs = async (): Promise<NodeFs> => (await opaqueImport("node", ":fs/promises")) as NodeFs;

const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

/** INBASH_IMAGE, else the newest `~/.cache/inbash/images/alpine-*` holding a manifest.json. */
export async function defaultImageDir(): Promise<string> {
  const explicit = env("INBASH_IMAGE");
  if (explicit !== undefined && explicit !== "") return explicit;
  const home = env("HOME") ?? env("USERPROFILE");
  if (home === undefined) throw new Error("no image: pass options.image or set INBASH_IMAGE");
  const fs = await nodeFs();
  const root = `${home}/.cache/inbash/images`;
  let best: { dir: string; mtime: number } | null = null;
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith("alpine-")) continue;
    const dir = `${root}/${name}`;
    const st = await fs.stat(`${dir}/manifest.json`).catch(() => null);
    if (st !== null && (best === null || st.mtimeMs > best.mtime)) best = { dir, mtime: st.mtimeMs };
  }
  if (best === null) throw new Error(`no image: pass options.image, set INBASH_IMAGE, or put a build in ${root}/alpine-*`);
  return best.dir;
}

/** True in Node (and Bun/Deno's Node mode): boot() picks memory storage and fs snapshots there. */
export function isNode(): boolean {
  return typeof (globalThis as { process?: { versions?: { node?: unknown } } }).process?.versions?.node === "string";
}

/**
 * Resolve the GitHub Pages image for this package version. Any failure is rethrown
 * naming the URL, since a private repo (no Pages yet) or an unpublished tag answers 404.
 */
export async function resolveDefaultImage(options: ResolveImageOptions = {}): Promise<ResolvedImage> {
  try {
    return await resolveImage(DEFAULT_IMAGE_MANIFEST, options);
  } catch (cause) {
    if (options.signal?.aborted === true) throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Inbash.boot: could not load the default image from ${DEFAULT_IMAGE_MANIFEST} (${detail}); pass options.image or host the image (the default image is served from GitHub Pages once the repo is public), e.g. { image: { url: "/inbash/alpine/manifest.json" } }`,
      { cause },
    );
  }
}

/**
 * The image for boot(): a URL source goes through resolveImage (browser or Node);
 * a `{ dir }` source reads a build.sh dist directory. With no source, Node uses
 * INBASH_IMAGE or the newest ~/.cache build, and falls back to the GitHub Pages
 * image of this version; browsers go straight to it.
 */
export async function loadImage(source: ImageSource | undefined, options: ResolveImageOptions = {}): Promise<ResolvedImage> {
  let dir: string;
  if (source === undefined) {
    if (!isNode()) return resolveDefaultImage(options);
    try {
      dir = await defaultImageDir();
    } catch {
      return resolveDefaultImage(options);
    }
  } else if (typeof source === "object" && "dir" in source) dir = source.dir;
  else return resolveImage(source, options);
  const fs = await nodeFs();
  const manifest = JSON.parse(new TextDecoder().decode(await fs.readFile(`${dir}/manifest.json`))) as ImageManifest;
  return {
    manifest,
    load: async (artifact: Artifact) => {
      const bytes = await fs.readFile(`${dir}/${artifact.path}`);
      const copy = bytes.slice().buffer as ArrayBuffer;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
      const sha = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      if (sha !== artifact.sha256) throw new Error(`${artifact.path}: sha256 ${sha} != ${artifact.sha256}`);
      return copy;
    },
  };
}
