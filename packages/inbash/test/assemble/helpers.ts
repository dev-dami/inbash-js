/** Shared fakes for the assemble tests. */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageManifest } from "../../src/rootfs/image.ts";

const artifact = (path: string) => ({ path, bytes: 4, sha256: "0" });

/** A manifest testAdapter and TestGuest ignore: neither loads an artifact. */
export const FAKE_MANIFEST = {
  schema: 1,
  id: "fake",
  arch: "i386",
  kernel: artifact("vmlinuz"),
  initrd: artifact("initrd.gz"),
  bios: { seabios: artifact("seabios.bin"), vgabios: artifact("vgabios.bin"), v86Commit: "0" },
  cmdline: "",
  agentVersion: "1",
  packages: [],
  minMemoryBytes: 0,
} as unknown as ImageManifest;

/** A Node image source ({ dir }) holding only the manifest. */
export async function imageDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "inbash-assemble-"));
  await writeFile(join(dir, "manifest.json"), JSON.stringify(FAKE_MANIFEST));
  return dir;
}
