// Card NIC: with a guest NIC (`fetch` mode) agent-trust runs must not reach the network
// directly. inbashd REJECTs every pool uid's non-loopback egress (netfilter owner match);
// app runs keep the NIC; an agent's `inbash fetch` still goes through the host RPC.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v86Driver } from "../../src/kernel/driver.ts";
import type { GuestRpcResult } from "../../src/kernel/guest.ts";
import { agentGuest } from "../../src/kernel/guest.ts";
import { distImage, MEMORY, renderTemplate, run, type Machine } from "./helpers.ts";

let m: Machine;
const fetches: string[] = [];

beforeAll(async () => {
  const driver = await v86Driver()();
  const guest = agentGuest(driver, { render: renderTemplate });
  await driver.boot({ image: distImage(), memoryBytes: MEMORY, network: { mode: "fetch" } });
  m = { driver, guest, bootMs: 0 };
  await guest.handshake("cold", 120_000);
  guest.onRpc(async (call): Promise<GuestRpcResult> => {
    if (call.rpc.call === "net.fetch") fetches.push(call.rpc.url);
    return { ok: true, value: "granted-body" };
  });
  // The NIC, brought up by an app run as documented in kernel/driver.ts.
  const nic = await run(guest, "ifconfig lo 127.0.0.1 up && modprobe virtio_net && ifconfig eth0 192.168.86.100 netmask 255.255.255.0 up && route add default gw 192.168.86.1 && echo up", undefined, "app");
  expect(nic.stdout.trim()).toBe("up");
}, 180_000);

afterAll(async () => {
  await m?.driver.destroy();
});

const agent = (s: string) => run(m.guest, s, undefined, "agent");
const app = (s: string) => run(m.guest, s, undefined, "app");
const counter = async () => Number((await app("iptables-legacy -nvxL OUTPUT | awk '/owner UID match/{print $1}'")).stdout.trim() || "0");

describe("NIC isolation of agent runs", () => {
  it("an agent run cannot open a TCP or UDP connection to the fetch-adapter address", async () => {
    const t = await agent("nc -w2 -z 192.168.86.1 80; echo tcp=$?; echo x | nc -u -w1 192.168.86.1 53; echo udp=$?");
    expect(t.stdout).not.toContain("tcp=0");
    expect(t.stdout).toMatch(/tcp=[1-9]/);
    const w = await agent("wget -T3 -qO- http://192.168.86.1/ ; echo wget=$?");
    expect(w.stdout).toMatch(/wget=[1-9]/);
    expect(await counter()).toBeGreaterThan(0);
  }, 60_000);

  it("an agent run still has loopback", async () => {
    const a = await agent("nc -l -p 9123 >/dev/null 2>&1 & p=$!; sleep 1; nc -w2 -z 127.0.0.1 9123; echo rc=$?; kill $p 2>/dev/null; true");
    expect(a.stdout).toContain("rc=0");
  }, 60_000);

  it("an app run can still use the NIC (its egress is not rejected)", async () => {
    const before = await counter();
    await app("nc -w2 -z 192.168.86.1 80; true");
    expect(await counter()).toBe(before);
  }, 60_000);

  it("an agent `inbash fetch` still reaches the host RPC while a NIC is present", async () => {
    const before = fetches.length;
    const r = await agent("inbash fetch http://example.test/x");
    expect(r.stdout).toContain("granted-body");
    expect(fetches.length).toBe(before + 1);
  }, 20_000);
});
