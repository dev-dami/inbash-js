// Agent-trust uid pool against real v86 + inbashd: host FIFO queue, quarantine re-sweep, pool_exhausted.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Snapshot, Status } from "../../src/core/controller.ts";
import type { RuntimeEvent } from "../../src/core/events.ts";
import type { KernelDriver } from "../../src/kernel/driver.ts";
import { v86Driver } from "../../src/kernel/driver.ts";
import { agentGuest, type Guest } from "../../src/kernel/guest.ts";
import type { Process } from "../../src/runtime/process.ts";
import { MEMORY, distImage } from "../kernel/helpers.ts";
import { harness, type Harness } from "./helpers.ts";

let driver: KernelDriver;
let guest: Guest;
let h: Harness | undefined;

beforeAll(async () => {
  driver = await v86Driver()();
  guest = agentGuest(driver);
  await driver.boot({ image: distImage(), memoryBytes: MEMORY, network: { mode: "gateway" } });
  await guest.handshake("cold", 120_000);
});

afterEach(async () => {
  await h?.runtime.reap();
  h?.runtime.dispose();
  h = undefined;
});

afterAll(async () => {
  await driver?.destroy();
});

async function until(p: Process, status: Status, ms = 30_000): Promise<Snapshot<"process">> {
  const end = Date.now() + ms;
  while (p.inspect().status !== status && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(p.inspect().status).toBe(status);
  return p.inspect();
}

const UID_DIR = "/tmp/inbash/uid";

/** As root in the guest, write inb1..inb<count> uid files with `content(n)`. */
async function plant(rt: Harness, content: (n: number) => string, count: number): Promise<void> {
  const lines = Array.from({ length: count }, (_, i) => `echo '${content(i + 1)}' > ${UID_DIR}/inb${i + 1}`).join("; ");
  const r = await rt.runtime.exec(lines, { trust: "app" });
  expect(r.exitCode).toBe(0);
}
const unplant = async (rt: Harness): Promise<unknown> => await rt.runtime.exec(`rm -f ${UID_DIR}/inb*`, { trust: "app", reject: false });

describe("exec pool: real guest", () => {
  it("the guest image carries the pool (32 users)", async () => {
    h = harness(guest, { pool: { size: 32 } });
    const r = await h.runtime.exec("grep -c '^inb' /etc/passwd; cat /etc/inbash-uidpool", { trust: "app" });
    expect(r.stdout.trim().split("\n")).toEqual(["32", "32"]);
  });

  it("(a) pool size 3: the 4th concurrent agent `sleep 2` queues, then runs after one exits", async () => {
    const rt = (h = harness(guest, { pool: { size: 3 } }));
    const events: RuntimeEvent[] = [];
    rt.state.events.subscribe((e) => events.push(e), { since: 0 });
    const done = await Promise.all([1, 2, 3, 4].map(() => rt.runtime.exec("sleep 2", { reject: false })));
    expect(done.map((r) => r.exitCode)).toEqual([0, 0, 0, 0]);
    const queued = events.filter((e) => e.type === "process.queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.data).toMatchObject({ position: 1 });
    expect(events.filter((e) => e.type === "process.dequeued").map((e) => e.data)).toMatchObject([{ outcome: "acquired" }]);
    expect(rt.runtime.pool()).toMatchObject({ size: 3, free: 3 });
  });

  it("(b) three quarantined fakes among a full pool: the re-sweep reuses one", async () => {
    const rt = (h = harness(guest, { pool: { size: 32 } }));
    try {
      await plant(rt, (n) => (n <= 3 ? "q fake" : `live${n}`), 32);
      const r = await rt.runtime.exec("id -un", { reject: false });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toMatch(/^inb\d+$/);
    } finally {
      await unplant(rt);
    }
  });

  it("(c) every uid held by a live id: pool_exhausted after queueTimeoutMs", async () => {
    const rt = (h = harness(guest, { pool: { size: 32 } }));
    try {
      await plant(rt, (n) => `live${n}`, 32);
      const p = rt.runtime.exec("echo hi", { reject: false, queueTimeoutMs: 1500 });
      const snap = await until(p, "failed");
      expect(snap.error).toMatchObject({ code: "pool_exhausted" });
    } finally {
      await unplant(rt);
    }
  });
});
