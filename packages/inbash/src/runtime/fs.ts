/**
 * runtime.fs: DESIGNED (ARCHITECTURE.md §12), types only. Not wired into Runtime yet;
 * card FS implements it over bridge v2 after SEC.
 *
 * A namespace for trusted host code, not a fifth primitive: no controller, no Op.
 * Content never goes through JSON envelopes; writes emit `fs.write` events that carry
 * path, size and sha256 only. Paths are absolute guest paths. Operations run as root
 * (trust "app"); agent processes see files only through their uid's permissions.
 */
import type { Unsubscribe } from "../core/controller.ts";

export type FsData = string | Uint8Array | ReadableStream<Uint8Array>;

export interface FsStat {
  readonly path: string;
  readonly type: "file" | "dir" | "symlink" | "other";
  readonly size: number;
  /** Octal permission bits, e.g. 0o644. */
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtimeMs: number;
}

export interface FsWatchEvent {
  readonly kind: "create" | "modify" | "delete" | "rename";
  readonly path: string;
}

export interface FsApi {
  readonly readFile: {
    (path: string): Promise<Uint8Array>;
    (path: string, options: { readonly encoding: "utf8" }): Promise<string>;
  };
  /** Creates parent dirs only with `mkdirp`. Atomic: written to a temp name, then renamed. */
  readonly writeFile: (
    path: string,
    data: FsData,
    options?: { readonly mode?: number; readonly mkdirp?: boolean },
  ) => Promise<{ readonly size: number; readonly sha256: string }>;
  readonly list: (path: string) => Promise<readonly FsStat[]>;
  /** Resolves null when the path does not exist. */
  readonly stat: (path: string) => Promise<FsStat | null>;
  readonly mkdir: (path: string, options?: { readonly recursive?: boolean; readonly mode?: number }) => Promise<void>;
  readonly rm: (path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  /** Present only when the image has `inotifyd`. */
  readonly watch?: (path: string, listener: (event: FsWatchEvent) => void) => Unsubscribe;
}
