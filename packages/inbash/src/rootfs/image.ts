/**
 * Images are fetched at runtime, never bundled in npm. An image is what
 * images/alpine/build.sh exports (bzImage + gzip initramfs holding the whole
 * rootfs, ~11 MB) plus the pinned BIOS files, described by a manifest.
 * Artifacts are cached by sha256 in OPFS (browser) or ~/.cache/inbash (Node).
 */

import { VERSION } from "../version.ts";
export interface Artifact {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ImageManifest {
  readonly schema: 1;
  /** e.g. `alpine-3.21-i386-inbash1`. */
  readonly id: string;
  readonly arch: "i386";
  readonly kernel: Artifact;
  readonly initrd: Artifact;
  /** SeaBIOS + VGA BIOS from the v86 repo at a pinned commit (npm v86 ships none). */
  readonly bios: { readonly seabios: Artifact; readonly vgabios: Artifact; readonly v86Commit: string };
  readonly cmdline: string;
  readonly agentVersion: string;
  /** apk names baked in (busybox, apk-tools, jq, sqlite, curl), so these work offline. */
  readonly packages: readonly string[];
  /** Smallest legal guest RAM: 64 MiB + initrd bytes, rounded up to 16 MiB. */
  readonly minMemoryBytes: number;
  /** Agent-trust pool users baked into the guest (INBASH_UID_POOL). Absent (older images): 16. */
  readonly uidPool?: number;
  /** Optional published golden snapshot per (memory, network) so first visit skips the cold boot. */
  readonly snapshots?: readonly { readonly key: string; readonly artifact: Artifact }[];
}

export type ImageSource =
  /** URL of manifest.json (same-origin or CORS-enabled); artifact paths resolve relative to it. */
  | string
  /** Same as a string; `integrity` is passed to fetch() for the manifest (SRI, e.g. "sha256-..."). */
  | { readonly url: string; readonly integrity?: string }
  /** Alias of `{ url }`. */
  | { readonly manifest: string; readonly integrity?: string }
  /** Node: images/alpine/dist produced by build.sh. */
  | { readonly dir: string };

export interface ResolvedImage {
  readonly manifest: ImageManifest;
  readonly load: (artifact: Artifact) => Promise<ArrayBuffer>;
}

export interface ResolveImageOptions {
  /** Default "opfs" where OPFS exists, else "none". ("fs" is Node's: runtime/image-node.ts.) */
  readonly cache?: "opfs" | "fs" | "none";
  /** Kernel + initrd bytes fetched so far (cache hits count at once) and their total. */
  readonly onProgress?: (fetched: number, total: number) => void;
  readonly signal?: AbortSignal;
}

/**
 * Manifest of the image matching this package version (browsers' and Node's last-resort default),
 * served from GitHub Pages, which sends `Access-Control-Allow-Origin: *`. GitHub release assets
 * have no CORS headers, so browsers cannot fetch them. Pages works once the repo is public.
 */
export const DEFAULT_IMAGE_MANIFEST: string = `https://dev-dami.github.io/inbash-js/image/v${VERSION}/manifest.json`;

/** OPFS directory holding fetched artifacts, one file per sha256. */
const OPFS_CACHE_DIR = "inbash-images";

/**
 * Fetch the manifest at a URL, then the kernel, initrd and BIOS files (relative
 * to it), verify each sha256, and hold them in memory until the driver loads
 * them. Everything is fetched before this resolves, so `onProgress` covers the
 * whole download. `load` hands each buffer out once (the worker driver transfers
 * it); loading the same artifact again fetches it again.
 */
export async function resolveImage(source: ImageSource, options: ResolveImageOptions = {}): Promise<ResolvedImage> {
  const ref =
    typeof source === "string"
      ? { url: source, integrity: undefined }
      : "url" in source
        ? { url: source.url, integrity: source.integrity }
        : "manifest" in source
          ? { url: source.manifest, integrity: source.integrity }
          : null;
  if (ref === null) throw new Error("resolveImage: { dir } images are Node-only; pass { url } in browsers");
  const { signal, onProgress } = options;
  const base = new URL(ref.url, (globalThis as { location?: { href: string } }).location?.href);
  const res = await fetch(base, {
    ...(signal === undefined ? {} : { signal }),
    ...(ref.integrity === undefined ? {} : { integrity: ref.integrity }),
  });
  if (!res.ok) throw new Error(`image manifest ${base.href}: HTTP ${res.status}`);
  const manifest = (await res.json()) as ImageManifest;
  if (manifest.schema !== 1 || manifest.arch !== "i386") {
    throw new Error(`image manifest ${base.href}: unsupported schema ${String(manifest.schema)} / arch ${String(manifest.arch)}`);
  }

  const cacheDir = await openCacheDir(options.cache);
  // Progress counts kernel + initrd, the same bytes MachineDetail.image reports once booting.
  const counted = new Set([manifest.kernel.path, manifest.initrd.path]);
  const total = manifest.kernel.bytes + manifest.initrd.bytes;
  let fetched = 0;
  onProgress?.(0, total);
  const fetchOne = (artifact: Artifact): Promise<ArrayBuffer> =>
    fetchArtifact(new URL(artifact.path, base), artifact, cacheDir, signal, (n) => {
      if (!counted.has(artifact.path)) return;
      fetched += n;
      onProgress?.(fetched, total);
    });

  const artifacts = [manifest.kernel, manifest.initrd, manifest.bios.seabios, manifest.bios.vgabios];
  const held = new Map<string, ArrayBuffer>();
  await Promise.all(artifacts.map(async (a) => held.set(a.path, await fetchOne(a))));
  return {
    manifest,
    load: async (artifact) => {
      const buffer = held.get(artifact.path);
      held.delete(artifact.path);
      if (buffer !== undefined && buffer.byteLength === artifact.bytes) return buffer;
      return fetchArtifact(new URL(artifact.path, base), artifact, cacheDir, signal, () => {});
    },
  };
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function openCacheDir(mode: ResolveImageOptions["cache"]): Promise<FileSystemDirectoryHandle | null> {
  if (mode === "none" || mode === "fs") return null;
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (typeof storage?.getDirectory !== "function") return null;
  try {
    return await (await storage.getDirectory()).getDirectoryHandle(OPFS_CACHE_DIR, { create: true });
  } catch {
    return null;
  }
}

async function fetchArtifact(
  url: URL,
  artifact: Artifact,
  cacheDir: FileSystemDirectoryHandle | null,
  signal: AbortSignal | undefined,
  onBytes: (n: number) => void,
): Promise<ArrayBuffer> {
  if (cacheDir !== null) {
    try {
      const file = await (await cacheDir.getFileHandle(artifact.sha256)).getFile();
      if (file.size === artifact.bytes) {
        const buffer = await file.arrayBuffer();
        if ((await sha256Hex(buffer)) === artifact.sha256) {
          onBytes(buffer.byteLength);
          return buffer;
        }
      }
    } catch {
      // Not cached or unreadable: fetch it.
    }
  }
  const res = await fetch(url, signal === undefined ? {} : { signal });
  if (!res.ok || res.body === null) throw new Error(`${url.href}: HTTP ${res.status}`);
  const out = new Uint8Array(artifact.bytes);
  let at = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.byteLength > out.byteLength) {
      await reader.cancel();
      throw new Error(`${url.href}: more than the manifest's ${artifact.bytes} bytes`);
    }
    out.set(value, at);
    at += value.byteLength;
    onBytes(value.byteLength);
  }
  if (at !== artifact.bytes) throw new Error(`${url.href}: got ${at} bytes, manifest says ${artifact.bytes}`);
  const sha = await sha256Hex(out.buffer);
  if (sha !== artifact.sha256) throw new Error(`${url.href}: sha256 ${sha} != ${artifact.sha256}`);
  if (cacheDir !== null) {
    try {
      const writable = await (await cacheDir.getFileHandle(artifact.sha256, { create: true })).createWritable();
      await writable.write(out);
      await writable.close();
    } catch {
      // Best effort: a full or unavailable OPFS only costs a re-fetch next time.
    }
  }
  return out.buffer;
}
