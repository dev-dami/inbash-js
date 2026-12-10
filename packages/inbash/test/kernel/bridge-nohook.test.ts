// BR fallback: bulkWrite with the notify hook off (v86Driver({ kickHook: false })) polls
// once per macrotask for guest buffers and still delivers port-1 frames byte-exact.
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import type { BulkStats } from "../../src/kernel/v86-driver.ts";
import { bootMachine, script, type Machine } from "./helpers.ts";

let m: Machine;
const R = "/tmp/inbash/rpc";
const stats = (): BulkStats => (m.driver as unknown as { bulkStats: () => BulkStats }).bulkStats();

beforeAll(async () => {
  m = await bootMachine(undefined, { kickHook: false });
  await m.guest.handshake("cold", 120_000);
});
afterAll(async () => {
  await m?.driver.destroy();
});

it("hook off: raw 1 MiB host->guest on port 1, md5 equal, stats.hooked false", async () => {
  const data = randomBytes(1024 * 1024);
  const tag = 5101;
  const fifo = `${R}/aw${tag}`;
  const h = m.guest.spawn({
    id: "nohook",
    command: script(
      `mkfifo ${fifo}; exec 9<>${fifo}; ln -sf ${fifo} ${R}/${tag}.w; echo ready; read -r _ <&9; f=${R}/${tag}.res; echo $(md5sum < $f | cut -d' ' -f1) $(stat -c %s $f); rm -f $f ${R}/${tag}.w ${fifo}`,
    ),
  });
  let s = "";
  let ready = (): void => {};
  const isReady = new Promise<void>((r) => (ready = r));
  h.onOutput((_st, b) => {
    s += Buffer.from(b).toString();
    if (s.startsWith("ready\n")) ready();
  });
  await isReady;
  const head = Buffer.from(`INB2 RAWX ${String(tag).padStart(10)} ${String(data.length).padStart(10)}\n`);
  await m.driver.bulkWrite(1, new Uint8Array(Buffer.concat([head, data])));
  await h.exit;
  expect(s.slice("ready\n".length)).toBe(`${createHash("md5").update(data).digest("hex")} ${data.length}\n`);
  expect(stats()).toMatchObject({ hooked: false, kicks: 0, port1Generic: true });
  expect(stats().waits).toBeGreaterThan(0);
});
