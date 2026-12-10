/**
 * Images are fetched at runtime, never bundled in npm. An image is what
 * images/alpine/build.sh exports (bzImage + gzip initramfs holding the whole
 * rootfs, ~11 MB) plus the pinned BIOS files, described by a manifest.
 * Artifacts are cached by sha256 in OPFS (browser) or ~/.cache/inbash (Node).
 */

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
  /** Optional published golden snapshot per (memory, network) so first visit skips the cold boot. */
  readonly snapshots?: readonly { readonly key: string; readonly artifact: Artifact }[];
}

export type ImageSource =
  /** URL of manifest.json (same-origin or CORS-enabled); artifact paths resolve relative to it. */
  | string
  | { readonly manifest: string; readonly integrity?: string }
  /** Node: images/alpine/dist produced by build.sh. */
  | { readonly dir: string };

export interface ResolvedImage {
  readonly manifest: ImageManifest;
  readonly load: (artifact: Artifact) => Promise<ArrayBuffer>;
}

export function resolveImage(
  source: ImageSource,
  options?: {
    readonly cache?: "opfs" | "fs" | "none";
    readonly onProgress?: (fetched: number, total: number) => void;
    readonly signal?: AbortSignal;
  },
): Promise<ResolvedImage> {
  void source;
  void options;
  throw new Error("not implemented");
}
