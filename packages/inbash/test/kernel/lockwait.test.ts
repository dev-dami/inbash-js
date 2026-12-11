// GUEST-A1: a stuck holder of the run's $INBASH_CHAN/w lock must not hang other inbash calls.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GuestRpcResult } from "../../src/kernel/guest.ts";
import { bootMachine, run, type Machine } from "./helpers.ts";

let m: Machine;

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
  m.guest.onRpc(async (): Promise<GuestRpcResult> => ({ ok: true, value: "v" }));
}, 180_000);

afterAll(async () => {
  await m?.driver.destroy();
});

const agent = (source: string) => run(m.guest, source, undefined, "agent");

describe("inbash lock wait", () => {
  it("fails with exit 2 and a message when the lock stays held past INBASH_LOCK_TIMEOUT", async () => {
    const a = await agent(
      '( exec 9<>$INBASH_CHAN/w; flock 9; exec sleep 30 ) >/dev/null 2>&1 &\nsleep 1\nINBASH_LOCK_TIMEOUT=2 inbash store get n k; echo rc=$?\nkill %1 2>/dev/null',
    );
    expect(a.stderr).toContain("inbash: lock busy for 2s");
    expect(a.stdout).toContain("rc=2");
    expect(a.ms).toBeLessThan(6000 + 1500);
  }, 60_000);

  it("succeeds when the holder releases before the timeout", async () => {
    const a = await agent(
      '( exec 9<>$INBASH_CHAN/w; flock 9; exec sleep 2 ) >/dev/null 2>&1 &\nsleep 1\nINBASH_LOCK_TIMEOUT=10 inbash store get n k; echo rc=$?',
    );
    expect(a.stdout).toContain("rc=0");
  }, 60_000);
});
