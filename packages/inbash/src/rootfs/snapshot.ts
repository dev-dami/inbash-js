/**
 * Snapshots are the boot path and the guest-filesystem persistence path.
 * Cold boot is 8-11 s; restore is ~330 ms. The rootfs is RAM, so a v86 state
 * blob *is* the filesystem.
 *
 * OPFS layout (browser; Node uses ~/.cache/inbash/<scope>/ or memory):
 *   inbash/<scope>/snapshots/golden-<key>.v86   clean, agent READY, nothing run yet
 *   inbash/<scope>/snapshots/session-a.v86      A/B slots for the user's machine
 *   inbash/<scope>/snapshots/session-b.v86
 *   inbash/<scope>/snapshots/index.json         { slot, key, savedAt, seq, bytes } written last (atomic pointer)
 *
 * Boot order: valid session -> golden (local, else manifest.snapshots) -> cold
 * boot (then save golden in idle time).
 *
 * Invalidation: `key` = sha256 of the SnapshotKeyParts below. Any mismatch
 * deletes the blob and falls through. A blob that fails to restore within 5 s
 * is deleted and counted (`machine.phase` detail "snapshot-rejected").
 *
 * Session saves: 30 s after the last process exits (debounced), on
 * `visibilitychange: hidden` (best effort: a 56 MB write may not finish), and on
 * `machine.cancel`. Writes go to the inactive slot; index.json flips after the
 * write completes, so a torn write never replaces a good snapshot.
 *
 * Restore never resurrects processes: after PONG the runtime REAPs orphans and
 * cron recovery marks their runs interrupted. Durable data (store, cron, events)
 * never lives in a snapshot; it is in SQLite.
 */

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
  readonly bytes: number;
  /** Event seq at save time, so UIs can say "guest state from 14:02". */
  readonly seq: number;
}

export interface SnapshotStore {
  readonly key: (parts: SnapshotKeyParts) => Promise<string>;
  readonly loadBest: (key: string, mode: SnapshotMode) => Promise<{ readonly info: SnapshotInfo; readonly state: ArrayBuffer } | null>;
  readonly save: (kind: "golden" | "session", key: string, state: ArrayBuffer, seq: number) => Promise<SnapshotInfo>;
  readonly reject: (info: SnapshotInfo) => Promise<void>;
  /** Delete every blob whose key differs from `keep`. */
  readonly prune: (keep: string) => Promise<number>;
  readonly usage: () => Promise<number>;
}

export function snapshotStore(options: { readonly scope: string; readonly backend: "opfs" | "fs" | "memory" }): SnapshotStore {
  void options;
  throw new Error("not implemented");
}
