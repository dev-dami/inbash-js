// card FS: m.guest.fs on a real v86 machine (protocol layer, before createFs).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { bootMachine, run, type Machine } from "./helpers.ts";

let m: Machine;
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const p of parts) yield p;
}

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
});
afterAll(async () => {
  await m?.driver.destroy();
});

describe("kernel: guest.fs", () => {
  const fs = () => m.guest.fs!;

  it("write (atomic) + read + stat", async () => {
    const data = randomBytes(300_000);
    const w = await fs().write("/tmp/fs-a/x.bin", "", true, chunks(data.subarray(0, 100_000), data.subarray(100_000)));
    expect(w.exit).toBe(0);
    const got: Uint8Array[] = [];
    const r = await fs().call("read", ["/tmp/fs-a/x.bin"], (b) => got.push(b));
    expect(r.exit).toBe(0);
    expect(dec(r.body)).toBe(String(data.length));
    expect(createHash("sha256").update(Buffer.concat(got)).digest("hex")).toBe(createHash("sha256").update(data).digest("hex"));
    const s = await fs().call("stat", ["/tmp/fs-a/x.bin"]);
    expect(dec(s.body).trim()).toMatch(/^regular file\|300000\|644\|0\|0\|\d+$/);
    expect((await run(m.guest, "ls -A /tmp/fs-a")).stdout).toBe("x.bin\n");
  });

  it("stat missing, read missing, mkdir, rename, rm", async () => {
    expect(await fs().call("stat", ["/tmp/nope"])).toMatchObject({ exit: 0 });
    expect(dec((await fs().call("stat", ["/tmp/nope"])).body)).toBe("");
    expect(dec((await fs().call("read", ["/tmp/nope"])).body)).toBe("ENOENT");
    expect((await fs().call("mkdir", ["/tmp/fs-b/c/d", "1", ""])).exit).toBe(0);
    expect((await fs().write("/tmp/fs-b/c/f", "600", false, chunks(Buffer.from("hi")))).exit).toBe(0);
    expect(dec((await fs().call("stat", ["/tmp/fs-b/c/f"])).body)).toMatch(/\|2\|600\|/);
    expect((await fs().call("rename", ["/tmp/fs-b/c/f", "/tmp/fs-b/g"])).exit).toBe(0);
    expect(dec((await fs().call("rm", ["/tmp/fs-b/c", "0", "0"])).body)).toBe("EISDIR");
    expect((await fs().call("rm", ["/tmp/fs-b/c", "1", "0"])).exit).toBe(0);
    expect((await run(m.guest, "ls /tmp/fs-b")).stdout).toBe("g\n");
  });

  it("list survives names with a newline", async () => {
    await run(m.guest, "mkdir -p /tmp/fs-l && cd /tmp/fs-l && echo a > plain && echo b > \"$(printf 'we\\nird')\" && echo c > .hid");
    const r = await fs().call("list", ["/tmp/fs-l"]);
    expect(r.exit).toBe(0);
    const lines = dec(r.body).split("\n").filter(Boolean);
    expect(lines.some((l) => l.startsWith("regular file|2|") && l.endsWith("/tmp/fs-l/plain"))).toBe(true);
    expect(lines.some((l) => l.endsWith("/tmp/fs-l/.hid"))).toBe(true);
    expect(lines.some((l) => l.startsWith("Nregular file|") && l.endsWith("/tmp/fs-l/we\\nird"))).toBe(true);
  });

  it("watch: create, modify, delete", async () => {
    await run(m.guest, "mkdir -p /tmp/fs-w");
    const seen: string[] = [];
    const w = fs().watch("/tmp/fs-w", (l, p) => seen.push(`${l}:${p}`));
    expect((await w.ready).exit).toBe(0);
    await run(m.guest, "echo 1 > /tmp/fs-w/a; echo 2 >> /tmp/fs-w/a; rm /tmp/fs-w/a");
    for (let i = 0; i < 40 && !seen.some((e) => e.startsWith("d:")); i++) await new Promise((r) => setTimeout(r, 250));
    w.stop();
    expect(seen.some((e) => e.startsWith("n:/tmp/fs-w/a"))).toBe(true);
    expect(seen.some((e) => e.startsWith("w:/tmp/fs-w/a"))).toBe(true);
    expect(seen.some((e) => e.startsWith("d:/tmp/fs-w/a"))).toBe(true);
  });
});
