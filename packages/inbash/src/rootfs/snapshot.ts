/**
 * Snapshots are the boot path and the guest-filesystem persistence path.
 * Cold boot is 8-22 s; restore is ~330-715 ms. The rootfs is RAM, so a v86 state
 * blob *is* the filesystem.
 *
 * Layout (OPFS in browsers; a directory in Node, default ~/.cache/inbash/snapshots/<scope>):
 *   inbash/<scope>/snapshots/golden-<key>.v86   clean, agent READY, nothing run yet
 *   inbash/<scope>/snapshots/session-a.v86      A/B slots for the user's machine
 *   inbash/<scope>/snapshots/session-b.v86
 *   inbash/<scope>/snapshots/index.json         { session, golden } pointers, written last (atomic pointer)
 *
 * Boot order: valid session -> golden -> cold boot (then save golden in idle time).
 *
 * Invalidation: `key` = sha256 of the SnapshotKeyParts below. A mismatch deletes
 * the blob and falls through. A blob that fails to restore within 5 s is deleted
 * (`reject`) and the next candidate is tried.
 *
 * Session saves: 30 s after the last process exits (debounced), on
 * `visibilitychange: hidden` (best effort: a 56 MB write may not finish), and on
 * shutdown. Writes go to the inactive slot; index.json flips after the write
 * completes, so a torn write never replaces a good snapshot.
 *
 * Restore speed first: session blobs are read on every reload, so they are stored
 * raw (gunzip of a ~73 MB state costs ~2.4 s in Node, more than the restore
 * itself). In browsers golden blobs are gzipped (CompressionStream) to save
 * quota; the fs backend (Node) stores everything raw.
 *
 * Restore never resurrects processes: after PONG the runtime REAPs orphans and
 * cron recovery marks their runs interrupted. Durable data (store, cron, events)
 * never lives in a snapshot; it is in SQLite.
 */
import { opaqueImport } from "../kernel/driver.ts";

export interface SnapshotKeyParts {
  readonly driver: string;
  readonly imageId: string;
  readonly kernelSha256: string;
  readonly initrdSha256: string;
  readonly biosSha256: string;
  readonly agentVersion: string;
  readonly memoryBytes: number;
  readonly network: "gateway" | "fetch" | "wisp";
}

export type SnapshotMode =
  /** Golden + session (default with storage "persistent"): reopen restores your guest filesystem. */
  | "session"
  /** Golden only: fast boot, guest filesystem resets every load. Default with storage "memory". */
  | "golden"
  /** Always cold boot. For tests of the boot path. */
  | "off";

export interface SnapshotInfo {
  readonly kind: "golden" | "session";
  readonly key: string;
  readonly savedAt: number;
  /** Uncompressed v86 state bytes. */
  readonly bytes: number;
  /** Bytes on disk (gzip when `gzip`). */
  readonly stored: number;
  readonly gzip: boolean;
  /** Event seq at save time, so UIs can say "guest state from 14:02". */
  readonly seq: number;
  /** Blob file name in the snapshot directory. */
  readonly file: string;
  /**
   * Whether guest processes were running when the state was taken. False lets a restore
   * skip REAP (when the agent also reports none). Absent in older indexes: treat as true.
   */
  readonly live?: boolean;
}

export interface SnapshotStore {
  readonly key: (parts: SnapshotKeyParts) => Promise<string>;
  /** The best valid snapshot for `key` under `mode` (session, else golden), or null. Stale blobs are deleted on the way; blobs whose file is in `skip` are passed over and kept. */
  readonly loadBest: (key: string, mode: SnapshotMode, skip?: readonly string[]) => Promise<{ readonly info: SnapshotInfo; readonly state: ArrayBuffer } | null>;
  /** Session: into the inactive A/B slot, then index.json flips. Golden: golden-<key>.v86, then index.json. */
  readonly save: (kind: "golden" | "session", key: string, state: ArrayBuffer | Uint8Array, seq: number, live?: boolean) => Promise<SnapshotInfo>;
  /** Delete the blob and its index pointer (it failed to restore). */
  readonly reject: (info: SnapshotInfo) => Promise<void>;
  /** Delete every blob whose key differs from `keep`; returns how many. */
  readonly prune: (keep: string) => Promise<number>;
  /** Bytes on disk. */
  readonly usage: () => Promise<number>;
  /** The index pointers (no blob reads). */
  readonly list: () => Promise<readonly SnapshotInfo[]>;
  /** Delete everything in this scope's snapshot directory. */
  readonly clear: () => Promise<void>;
}

export interface SnapshotStoreOptions {
  readonly scope: string;
  readonly backend: "opfs" | "fs" | "memory";
  /** fs: the directory. Default `~/.cache/inbash/snapshots/<scope>`. */
  readonly dir?: string;
  /** gzip blobs: every one, none, or golden only. Default: false for "fs", else "golden" where CompressionStream exists. */
  readonly compress?: boolean | "golden";
}

/** Raw blob storage, one flat directory. */
interface Blobs {
  readonly read: (name: string) => Promise<Uint8Array | null>;
  /** Atomic per file: a reader sees the old or the new bytes, never a torn file. */
  readonly write: (name: string, data: Uint8Array) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  readonly list: () => Promise<readonly { readonly name: string; readonly bytes: number }[]>;
}

interface Index {
  readonly v: 1;
  readonly session: SnapshotInfo | null;
  readonly golden: SnapshotInfo | null;
}

const INDEX = "index.json";
const EMPTY: Index = { v: 1, session: null, golden: null };
const SLOTS = ["session-a.v86", "session-b.v86"] as const;

export function snapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  const blobs = options.backend === "memory" ? memoryBlobs() : options.backend === "fs" ? fsBlobs(options) : opfsBlobs(options.scope);
  const compress = options.compress ?? (options.backend === "fs" || typeof CompressionStream !== "function" ? false : "golden");
  // Writers (save, reject, prune) run one at a time so index.json flips stay ordered.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work);
    chain = next.catch(() => {});
    return next;
  };

  const readIndex = async (): Promise<Index> => {
    const raw = await blobs.read(INDEX).catch(() => null);
    if (raw === null) return EMPTY;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<Index>;
      return parsed.v === 1 ? { v: 1, session: parsed.session ?? null, golden: parsed.golden ?? null } : EMPTY;
    } catch {
      return EMPTY;
    }
  };
  const writeIndex = (index: Index): Promise<void> => blobs.write(INDEX, new TextEncoder().encode(JSON.stringify(index)));

  const drop = async (index: Index, kind: "golden" | "session"): Promise<Index> => {
    const info = index[kind];
    if (info === null) return index;
    const next = { ...index, [kind]: null };
    await writeIndex(next);
    await blobs.remove(info.file);
    return next;
  };

  const read = async (info: SnapshotInfo): Promise<ArrayBuffer | null> => {
    const raw = await blobs.read(info.file).catch(() => null);
    if (raw === null || raw.byteLength !== info.stored) return null;
    const state = info.gzip ? await gunzip(raw).catch(() => null) : exact(raw);
    return state !== null && state.byteLength === info.bytes ? state : null;
  };

  return {
    key: async (parts) => {
      const canonical = JSON.stringify([
        parts.driver,
        parts.imageId,
        parts.kernelSha256,
        parts.initrdSha256,
        parts.biosSha256,
        parts.agentVersion,
        parts.memoryBytes,
        parts.network,
      ]);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
      return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    },

    loadBest: async (key, mode, skip = []) => {
      if (mode === "off") return null;
      return serial(async () => {
        let index = await readIndex();
        for (const kind of mode === "session" ? (["session", "golden"] as const) : (["golden"] as const)) {
          const info = index[kind];
          if (info === null || skip.includes(info.file)) continue;
          if (info.key !== key) {
            index = await drop(index, kind);
            continue;
          }
          const state = await read(info);
          if (state !== null) return { info, state };
          index = await drop(index, kind);
        }
        return null;
      });
    },

    save: (kind, key, state, seq, live = true) =>
      serial(async () => {
        const index = await readIndex();
        const raw = state instanceof Uint8Array ? state : new Uint8Array(state);
        const zipped = compress === true || (compress === "golden" && kind === "golden");
        const data = zipped ? await gzip(raw) : raw;
        const file = kind === "golden" ? `golden-${key}.v86` : index.session?.file === SLOTS[0] ? SLOTS[1] : SLOTS[0];
        await blobs.write(file, data);
        const info: SnapshotInfo = { kind, key, savedAt: Date.now(), bytes: raw.byteLength, stored: data.byteLength, gzip: zipped, seq, file, live };
        const previous = index[kind];
        await writeIndex({ ...index, [kind]: info });
        // A golden for another key is dead weight; the inactive session slot is kept for the next save.
        if (kind === "golden" && previous !== null && previous.file !== file) await blobs.remove(previous.file);
        return info;
      }),

    reject: (info) =>
      serial(async () => {
        const index = await readIndex();
        if (index[info.kind]?.file === info.file) await drop(index, info.kind);
        else await blobs.remove(info.file);
      }),

    prune: (keep) =>
      serial(async () => {
        let index = await readIndex();
        for (const kind of ["session", "golden"] as const) if (index[kind] !== null && index[kind].key !== keep) index = await drop(index, kind);
        const live = new Set([INDEX, index.session?.file, index.golden?.file]);
        let removed = 0;
        for (const { name } of await blobs.list()) {
          if (live.has(name)) continue;
          await blobs.remove(name);
          removed++;
        }
        return removed;
      }),

    usage: async () => (await blobs.list()).reduce((sum, b) => sum + b.bytes, 0),

    list: async () => {
      const index = await readIndex();
      return [index.session, index.golden].filter((i): i is SnapshotInfo => i !== null);
    },

    clear: () =>
      serial(async () => {
        for (const { name } of await blobs.list()) await blobs.remove(name);
      }),
  };
}

const exact = (bytes: Uint8Array): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? (bytes.buffer as ArrayBuffer) : (bytes.slice().buffer as ArrayBuffer);

const pipe = async (bytes: Uint8Array, transform: CompressionStream | DecompressionStream): Promise<ArrayBuffer> =>
  new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform)).arrayBuffer();

const gzip = async (bytes: Uint8Array): Promise<Uint8Array> => new Uint8Array(await pipe(bytes, new CompressionStream("gzip")));
const gunzip = (bytes: Uint8Array): Promise<ArrayBuffer> => pipe(bytes, new DecompressionStream("gzip"));

function memoryBlobs(): Blobs {
  const files = new Map<string, Uint8Array>();
  return {
    read: async (name) => files.get(name) ?? null,
    write: async (name, data) => void files.set(name, data),
    remove: async (name) => void files.delete(name),
    list: async () => [...files].map(([name, data]) => ({ name, bytes: data.byteLength })),
  };
}

interface NodeFsP {
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly writeFile: (path: string, data: Uint8Array) => Promise<void>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly rm: (path: string, options: { force: boolean }) => Promise<void>;
  readonly mkdir: (path: string, options: { recursive: boolean }) => Promise<unknown>;
  readonly readdir: (path: string) => Promise<string[]>;
  readonly stat: (path: string) => Promise<{ readonly size: number }>;
}

function fsBlobs(options: SnapshotStoreOptions): Blobs {
  let ready: Promise<{ fs: NodeFsP; dir: string }> | null = null;
  const open = (): Promise<{ fs: NodeFsP; dir: string }> =>
    (ready ??= (async () => {
      const fs = (await opaqueImport("node", ":fs/promises")) as NodeFsP;
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
      const home = env["HOME"] ?? env["USERPROFILE"];
      const dir = options.dir ?? (home === undefined ? null : `${home}/.cache/inbash/snapshots/${options.scope}`);
      if (dir === null) throw new Error("snapshots: no HOME; pass a snapshot directory");
      await fs.mkdir(dir, { recursive: true });
      return { fs, dir };
    })());
  return {
    read: async (name) => {
      const { fs, dir } = await open();
      return fs.readFile(`${dir}/${name}`).catch(() => null);
    },
    write: async (name, data) => {
      const { fs, dir } = await open();
      const tmp = `${dir}/.${name}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, data);
        await fs.rename(tmp, `${dir}/${name}`);
      } catch (error) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
    },
    remove: async (name) => {
      const { fs, dir } = await open();
      await fs.rm(`${dir}/${name}`, { force: true });
    },
    list: async () => {
      const { fs, dir } = await open();
      const out: { name: string; bytes: number }[] = [];
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        const st = await fs.stat(`${dir}/${name}`).catch(() => null);
        if (st !== null) out.push({ name, bytes: st.size });
      }
      return out;
    },
  };
}

function opfsBlobs(scope: string): Blobs {
  let ready: Promise<FileSystemDirectoryHandle> | null = null;
  const open = (): Promise<FileSystemDirectoryHandle> =>
    (ready ??= (async () => {
      const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
      if (typeof storage?.getDirectory !== "function") throw new Error("snapshots: OPFS is not available");
      let dir = await storage.getDirectory();
      for (const part of ["inbash", scope, "snapshots"]) dir = await dir.getDirectoryHandle(part, { create: true });
      return dir;
    })());
  return {
    read: async (name) => {
      const dir = await open();
      const handle = await dir.getFileHandle(name).catch(() => null);
      if (handle === null) return null;
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    },
    write: async (name, data) => {
      const dir = await open();
      const handle = await dir.getFileHandle(name, { create: true });
      // createWritable writes a swap file; close() commits it atomically.
      const writable = await handle.createWritable();
      try {
        await writable.write(data as Uint8Array<ArrayBuffer>);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => undefined);
        throw error;
      }
    },
    remove: async (name) => {
      const dir = await open();
      await dir.removeEntry(name).catch(() => undefined);
    },
    list: async () => {
      const dir = await open();
      const out: { name: string; bytes: number }[] = [];
      for await (const [name, handle] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
        if (handle.kind === "file") out.push({ name, bytes: (await (handle as FileSystemFileHandle).getFile()).size });
      }
      return out;
    },
  };
}
