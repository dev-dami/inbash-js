/**
 * runtime.fs (ARCHITECTURE.md §12): file operations for trusted host code, over port 1
 * (protocol in kernel/guest.ts `GuestFs`). A namespace, not a fifth primitive: no
 * controller, no Op. Content never goes through JSON envelopes; `writeFile` emits an
 * `fs.write` event with path, size and sha256 only. Paths are absolute guest paths.
 * Operations run as root (trust "app"); agent processes see files only through their
 * own uid's permissions.
 *
 * `watch` reports events for the entries directly inside the watched directory (or the
 * file itself), via inotifyd. `{ recursive: true }` runs one inotifyd per subdirectory
 * (at most WATCH_MAX_DIRS, then one `fs.watch.limit` event). Limits: a name with a newline
 * cannot be read (event `unknown` with the directory; its first half may surface as a
 * `create` of a truncated name); a fresh-path atomic write is only a `create`; changes made
 * before `ready` resolves can be missed.
 */
import type { Unsubscribe } from "../core/controller.ts";
import type { GuestFs } from "../kernel/guest.ts";
import { sha256 } from "./sha256.ts";

export type FsData = string | Uint8Array | ReadableStream<Uint8Array>;

export interface FsStat {
  /** Absolute guest path. */
  readonly path: string;
  readonly type: "file" | "dir" | "symlink" | "other";
  readonly size: number;
  /** Octal permission bits, e.g. 0o644. */
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtimeMs: number;
}

export type FsWatchEvent =
  | { readonly kind: "create" | "modify" | "delete" | "rename"; readonly path: string }
  /** An event line that could not be parsed (a name with a newline): re-`list` `dir`. */
  | { readonly kind: "unknown"; readonly dir: string }
  /** Recursive watch reached the cap of watched directories; sent once, then no more are added. */
  | { readonly kind: "fs.watch.limit"; readonly dir: string };

/** Most directories one recursive watch holds (one inotifyd each). */
export const WATCH_MAX_DIRS = 256;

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
  /** Non-recursive (see the file header). */
  /**
   * Non-recursive unless `recursive` (see the file header). The returned function stops the
   * watch; its `ready` promise resolves once inotifyd is armed, so a change made after
   * `await w.ready` is reported.
   */
  readonly watch: (
    path: string,
    listener: (event: FsWatchEvent) => void,
    options?: { readonly recursive?: boolean },
  ) => Unsubscribe & { readonly ready: Promise<void> };
}

/** `code` is the guest's error name (ENOENT, EISDIR, EEXIST, ENOTDIR, ENOSPC, EINVAL, EIO, ...) or "EFAIL". */
export class FsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FsError";
  }
}

export interface FsDeps {
  /** The guest's fs verbs; waits until the machine is up, rejects once it is down. */
  readonly guest: () => Promise<GuestFs>;
  readonly emit: (event: { readonly path: string; readonly size: number; readonly sha256: string }) => void;
  /** Cap on directories in one recursive watch. Default WATCH_MAX_DIRS; for tests. */
  readonly watchMaxDirs?: number;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();
const TEMP = /(^|\/)\.inbash-w\d+(\.[A-Za-z0-9]{6})?$/;

function norm(path: string): string {
  if (typeof path !== "string" || !path.startsWith("/")) throw new FsError("EINVAL", `fs: path must be absolute: ${JSON.stringify(path)}`);
  if (/[\0\n]/.test(path)) throw new FsError("EINVAL", "fs: path contains NUL or newline");
  if (utf8.encode(path).length > 1024) throw new FsError("EINVAL", "fs: path longer than 1024 bytes");
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

function resolvesToRoot(p: string): boolean {
  let depth = 0;
  for (const c of p.split("/")) {
    if (c === "" || c === ".") continue;
    if (c === "..") depth = Math.max(0, depth - 1);
    else depth++;
  }
  return depth === 0;
}

function fail(r: { readonly exit: number; readonly body: Uint8Array }, what: string): never {
  const text = utf8d.decode(r.body).trim();
  const code = /^E[A-Z]+$/.test(text) ? text : "EFAIL";
  throw new FsError(code, `fs ${what}: ${text || "failed"}`);
}

const TYPES: Record<string, FsStat["type"]> = {
  "regular file": "file",
  "regular empty file": "file",
  directory: "dir",
  "symbolic link": "symlink",
};

function parseStat(path: string, rec: string): FsStat {
  const f = rec.split("|");
  return {
    path,
    type: TYPES[f[0]!] ?? "other",
    size: Number(f[1]),
    mode: parseInt(f[2]!, 8),
    uid: Number(f[3]),
    gid: Number(f[4]),
    mtimeMs: Number(f[5]) * 1000,
  };
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function* source(data: FsData): AsyncGenerator<Uint8Array> {
  if (typeof data === "string") yield utf8.encode(data);
  else if (data instanceof Uint8Array) yield data;
  else {
    const reader = data.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export function createFs(deps: FsDeps): FsApi {
  // eslint-disable-next-line prefer-const
  let fs: FsApi;
  const call = async (verb: string, args: readonly string[], onData?: (b: Uint8Array) => void) => (await deps.guest()).call(verb, args, onData);

  async function readFile(path: string, options?: { readonly encoding: "utf8" }): Promise<never> {
    const p = norm(path);
    const parts: Uint8Array[] = [];
    let n = 0;
    const r = await call("read", [p], (b) => {
      parts.push(b);
      n += b.length;
    });
    if (r.exit !== 0) fail(r, `read ${p}`);
    if (Number(utf8d.decode(r.body)) !== n) throw new FsError("EIO", `fs read ${p}: got ${n} bytes, the guest sent ${utf8d.decode(r.body)}`);
    const bytes = concat(parts, n);
    return (options?.encoding === "utf8" ? utf8d.decode(bytes) : bytes) as never;
  }

  const stat = async (path: string): Promise<FsStat | null> => {
    const p = norm(path);
    const r = await call("stat", [p]);
    if (r.exit !== 0) fail(r, `stat ${p}`);
    const text = utf8d.decode(r.body).trim();
    return text === "" ? null : parseStat(p, text);
  };

  fs = {
    readFile: readFile as FsApi["readFile"],
    stat,
    async writeFile(path, data, options) {
      const p = norm(path);
      const hash = sha256();
      let size = 0;
      async function* hashed(): AsyncGenerator<Uint8Array> {
        for await (const c of source(data)) {
          hash.update(c);
          size += c.length;
          yield c;
        }
      }
      const mode = options?.mode === undefined ? "" : (options.mode & 0o7777).toString(8);
      const g = await deps.guest();
      const r = await g.write(p, mode, options?.mkdirp === true, hashed());
      if (r.exit !== 0) fail(r, `write ${p}`);
      const out = { size, sha256: hash.digest() };
      deps.emit({ path: p, ...out });
      return out;
    },
    async list(path) {
      const p = norm(path);
      const r = await call("list", [p]);
      if (r.exit !== 0) fail(r, `list ${p}`);
      const out: FsStat[] = [];
      for (const line of utf8d.decode(r.body).split("\n")) {
        if (line === "") continue;
        const escaped = line.startsWith("N");
        const f = (escaped ? line.slice(1) : line).split("|");
        const full = f.slice(6).join("|");
        const name = escaped ? full.replace(/\\([n\\])/g, (_, c: string) => (c === "n" ? "\n" : "\\")) : full;
        out.push(parseStat(name, f.slice(0, 6).join("|")));
      }
      return out;
    },
    async mkdir(path, options) {
      const p = norm(path);
      const r = await call("mkdir", [p, options?.recursive ? "1" : "0", options?.mode === undefined ? "" : (options.mode & 0o7777).toString(8)]);
      if (r.exit !== 0) fail(r, `mkdir ${p}`);
    },
    async rm(path, options) {
      const p = norm(path);
      if (resolvesToRoot(p)) throw new FsError("EINVAL", "fs rm: refusing to remove /");
      const r = await call("rm", [p, options?.recursive ? "1" : "0", options?.force ? "1" : "0"]);
      if (r.exit !== 0) fail(r, `rm ${p}`);
    },
    async rename(from, to) {
      const a = norm(from);
      const b = norm(to);
      const r = await call("rename", [a, b]);
      if (r.exit !== 0) fail(r, `rename ${a}`);
    },
    watch(path, listener, options) {
      const root = norm(path);
      const recursive = options?.recursive === true;
      const max = deps.watchMaxDirs ?? WATCH_MAX_DIRS;
      let stopped = false;
      let limitReported = false;
      // Paths known to exist (seeded by a listing, then tracked): an atomic write onto a new
      // name is a "create", onto a known one a "modify".
      const known = new Set<string>();
      // One inotifyd per watched directory (the root alone unless recursive).
      const stops = new Map<string, () => void>();
      const claimed = new Set<string>();
      let probeSeq = 0;

      const emit = (e: FsWatchEvent): void => {
        if (!stopped) listener(e);
      };
      const drop = (dir: string): void => {
        for (const d of [...stops.keys()]) {
          if (d === dir || d.startsWith(dir === "/" ? "/" : `${dir}/`)) {
            stops.get(d)?.();
            stops.delete(d);
            claimed.delete(d);
          }
        }
      };

      /** Starts inotifyd on one directory and resolves once it is armed. */
      const arm = async (dir: string): Promise<boolean> => {
        if (stopped || claimed.has(dir)) return false;
        if (claimed.size >= max) {
          if (!limitReported) {
            limitReported = true;
            emit({ kind: "fs.watch.limit", dir });
          }
          return false;
        }
        claimed.add(dir);
        let g: GuestFs;
        try {
          g = await deps.guest();
        } catch {
          claimed.delete(dir);
          return false;
        }
        if (stopped) return false;
        let afterTemp = false;
        let probe = "";
        let armed!: () => void;
        const armedP = new Promise<void>((r) => (armed = r));
        const w = g.watch(dir, (letters, at) => {
          if (probe !== "" && at === probe) {
            armed();
            return;
          }
          if (!/^[nwdmyDMc]+$/.test(letters) || at === "") {
            // A name with a newline: inotifyd output is line-based, so the event cannot be read.
            emit({ kind: "unknown", dir });
            return;
          }
          if (TEMP.test(at)) {
            // The atomic-write temp: its rename onto the target is one "modify".
            if (letters === "m") afterTemp = true;
            return;
          }
          const l = letters[0] ?? "";
          if (l === "y" && afterTemp) {
            afterTemp = false;
            const kind = known.has(at) ? "modify" : "create";
            known.add(at);
            emit({ kind, path: at });
            return;
          }
          afterTemp = false;
          if (l === "n") {
            // Already seen by the listing taken right after a directory was armed.
            if (known.has(at)) return;
            known.add(at);
          }
          if (l === "d" || l === "D") known.delete(at);
          if (recursive && (l === "d" || l === "D" || l === "m")) drop(at);
          const kind = l === "n" ? "create" : l === "w" || l === "c" ? "modify" : l === "d" || l === "D" ? "delete" : l === "m" || l === "y" ? "rename" : null;
          if (kind !== null) emit({ kind, path: at });
          if (recursive && (l === "n" || l === "y")) void addTree(at, true);
        });
        stops.set(dir, w.stop);
        let ok = false;
        try {
          ok = (await w.ready).exit === 0;
        } catch {
          // the machine went away
        }
        if (!ok) {
          stops.delete(dir);
          claimed.delete(dir);
          return false;
        }
        // The guest replies as soon as inotifyd is spawned, not once it is watching. Probe: make
        // and remove a temp-named directory inside and wait for its event (hidden from callers).
        // A file (or an unwritable dir) cannot be probed: resolve after the reply.
        for (let i = 0; i < 20 && !stopped; i++) {
          probe = `${dir === "/" ? "" : dir}/.inbash-w${900_000_000 + ++probeSeq}`;
          try {
            if ((await call("mkdir", [probe, "0", ""])).exit !== 0) break;
            await call("rm", [probe, "0", "1"]).catch(() => {});
          } catch {
            break;
          }
          const hit = await Promise.race([armedP.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 400))]);
          if (hit) break;
        }
        probe = "";
        return true;
      };

      /**
       * Arms `dir` and every directory below it (recursive mode), within the cap. For a directory
       * that appeared while watching (`fresh`), what is already inside it (made before its watch
       * was armed) is reported as `create`.
       */
      const addTree = async (dir: string, fresh = false): Promise<void> => {
        try {
          const st = await stat(dir);
          if (st === null || st.type !== "dir") return;
          if (!(await arm(dir)) && !claimed.has(dir)) return;
          for (const e of await fs.list(dir)) {
            const isNew = !known.has(e.path);
            known.add(e.path);
            if (fresh && isNew) emit({ kind: "create", path: e.path });
            if (e.type === "dir") await addTree(e.path, fresh);
          }
        } catch {
          // gone again, or the machine is down
        }
      };

      const ready = (async () => {
        try {
          for (const e of await fs.list(root)) known.add(e.path);
        } catch {
          // watching a file, or the directory is gone: nothing to seed
        }
        if (recursive) await addTree(root);
        else await arm(root);
      })().catch(() => {});
      const stop = (): void => {
        stopped = true;
        for (const s of stops.values()) s();
        stops.clear();
      };
      return Object.assign(stop, { ready });
    },
  };
  return fs;
}
