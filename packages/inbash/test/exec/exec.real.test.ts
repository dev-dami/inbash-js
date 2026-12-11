// runtime.exec against real v86 + Alpine i386 + inbashd, with the default render. One cold boot for the file.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sh, withOptions } from "../../src/core/command.ts";
import type { Snapshot, Status } from "../../src/core/controller.ts";
import type { KernelDriver } from "../../src/kernel/driver.ts";
import { v86Driver } from "../../src/kernel/driver.ts";
import { agentGuest, type Guest } from "../../src/kernel/guest.ts";
import type { Process } from "../../src/runtime/process.ts";
import { MEMORY, distImage } from "../kernel/helpers.ts";
import { harness, type Harness } from "./helpers.ts";

let driver: KernelDriver;
let guest: Guest;
let h: Harness;

beforeAll(async () => {
  driver = await v86Driver()();
  guest = agentGuest(driver);
  await driver.boot({ image: distImage(), memoryBytes: MEMORY, network: { mode: "gateway" } });
  await guest.handshake("cold", 120_000);
  h = harness(guest);
});

afterEach(async () => {
  await h?.runtime.reap();
});

afterAll(async () => {
  h?.runtime.dispose();
  await driver?.destroy();
});

async function until(p: Process, status: Status, ms = 20_000): Promise<Snapshot<"process">> {
  const end = Date.now() + ms;
  while (p.inspect().status !== status && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  expect(p.inspect().status).toBe(status);
  return p.inspect();
}

const procState = async (pid: number): Promise<string> =>
  (await h.runtime.exec(`grep State /proc/${pid}/status`, { trust: "app" })).stdout.trim();

describe("exec: real guest", () => {
  it('exec("apk add curl jq sqlite") exits 0 offline', async () => {
    const r = await h.runtime.exec("apk add curl jq sqlite", { trust: "app" });
    expect(r).toMatchObject({ exitCode: 0, signal: null });
  });

  it("sh quotes hostile args: printed literally by printf", async () => {
    const hostile = ["it's \"quoted\"", "$(echo pwned)", "`id`", "line1\nline2", "-n", "--", "a;b|c&d", "*", "$HOME"];
    const r = await h.runtime.exec(sh`printf '%s\n' ${hostile}`);
    expect(r.stdout).toBe(hostile.map((a) => `${a}\n`).join(""));
  });

  it("agent run without cwd starts in its private $TMPDIR; explicit cwd and app runs unchanged", async () => {
    const a = await h.runtime.exec('pwd; echo "$TMPDIR"');
    const [pwd, tmp] = a.stdout.trim().split("\n");
    expect(tmp).toMatch(/\/tmp$/);
    expect(pwd).toBe(tmp);
    expect((await h.runtime.exec(withOptions(sh`pwd`, { cwd: "/tmp" }))).stdout.trim()).toBe("/tmp");
    expect((await h.runtime.exec("pwd", { trust: "app" })).stdout.trim()).toBe("/root");
    expect((await h.runtime.exec(withOptions(sh`cat`, { stdin: "hi" }))).stdout).toBe("hi");
  });

  it("pause stops the process group (State T); resume continues it", async () => {
    const p = h.runtime.exec("sleep 100", { reject: false });
    const { detail } = await until(p, "running");
    expect(detail.pid).toBeTypeOf("number");
    const pid = detail.pid!;
    expect(await procState(pid)).toMatch(/^State:\s+S/);
    expect((await p.pause()).status).toBe("paused");
    expect(await procState(pid)).toMatch(/^State:\s+T/);
    expect((await p.resume()).status).toBe("running");
    expect(await procState(pid)).toMatch(/^State:\s+S/);
    await p.cancel();
    await p;
  });

  it("cancel `sleep 100` -> cancelled, signal TERM", async () => {
    const p = h.runtime.exec("sleep 100", { reject: false });
    await until(p, "running");
    expect((await p.cancel()).status).toBe("cancelled");
    const r = await p;
    expect(r).toMatchObject({ exitCode: null, signal: "TERM" });
    expect(p.inspect()).toMatchObject({ status: "cancelled", detail: { signal: "TERM", exitCode: null } });
  });
});
