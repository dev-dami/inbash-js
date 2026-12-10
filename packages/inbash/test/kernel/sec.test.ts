// SEC-a: guest-side isolation of agent-trust runs on real v86.
// An agent run executes as a pool user inbN; its RPCs reach the host only through its
// own root relay, which stamps the true run id (RPCA). These tests act as a hostile
// process inside run A and check it cannot reach run B or the shared channels.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GuestRpcCall, GuestRpcResult } from "../../src/kernel/guest.ts";
import { bootMachine, run, script, type Machine } from "./helpers.ts";

let m: Machine;
const calls: GuestRpcCall[] = [];
/** Calls whose key is in `gates` wait until the gate is opened. */
const gates = new Map<string, Promise<void>>();

beforeAll(async () => {
  m = await bootMachine();
  await m.guest.handshake("cold", 120_000);
  m.guest.onRpc(async (call): Promise<GuestRpcResult> => {
    calls.push(call);
    const key = "key" in call.rpc ? call.rpc.key : "";
    await gates.get(key);
    return { ok: true, value: `run=${call.run ?? "-"} from=${call.from ?? "-"} key=${key}` };
  });
  // The native helper (fixtures/sechelper.c): O_PATH fds and SysV/POSIX IPC objects.
  const b64 = readFileSync(new URL("./fixtures/sechelper.b64", import.meta.url), "utf8").replace(/\s/g, "");
  const h = await run(m.guest, `base64 -d > ${HELPER} && chmod 755 ${HELPER} && echo ok`, b64, "app");
  expect(h.stdout.trim()).toBe("ok");
}, 180_000);

const HELPER = "/usr/local/bin/sechelper";

afterAll(async () => {
  await m?.driver.destroy();
});

const agent = (source: string) => run(m.guest, source, undefined, "agent");
const app = (source: string) => run(m.guest, source, undefined, "app");

describe("SEC-a: agent runs are unprivileged", () => {
  it("an agent run is a pool user (uid != 0); an app run is root", async () => {
    const a = await agent("id -u; id -un");
    expect(a.exitCode).toBe(0);
    const [uid, name] = a.stdout.trim().split("\n");
    expect(Number(uid)).toBeGreaterThan(10000);
    expect(Number(uid)).toBeLessThanOrEqual(10016);
    expect(name).toMatch(/^inb([1-9]|1[0-6])$/);
    const r = await app("id -u");
    expect(r.stdout.trim()).toBe("0");
  });

  it("root's password is locked, no setuid/setgid file exists, su fails for an agent", async () => {
    const r = await app("grep '^root:' /etc/shadow | cut -d: -f2; find / -xdev -perm /6000 -type f | wc -l");
    expect(r.stdout.trim().split("\n")).toEqual(["!", "0"]);
    const a = await agent("su root -c 'id -u' </dev/null; echo rc=$?; su -s /bin/sh root -c 'id -u' </dev/null; echo rc=$?");
    expect(a.stdout).not.toMatch(/^0$/m);
    expect(a.stdout).not.toContain("rc=0");
  });

  it("an agent cannot open the shared queue, the ports, serial, the bulk lock or other runs' dirs", async () => {
    const paths = [
      "/tmp/inbash/out.fifo",
      "/tmp/inbash/rpcq.fifo",
      "/tmp/inbash/sleep.fifo",
      "/tmp/inbash/bulk.lock",
      "/tmp/inbash/agent.log",
      "/dev/hvc0",
      "/dev/vport0p1",
      "/dev/ttyS0",
      "/dev/console",
      "/tmp/inbash/p",
      "/tmp/inbash/rpc",
      "/tmp/inbash/s",
      "/tmp/inbash/tag",
      "/tmp/inbash/uid",
    ];
    const a = await agent(
      paths.map((p) => `f=; [ -r ${p} ] && f=r; [ -w ${p} ] && f=\${f}w; echo "${p}:\${f:--}"`).join("\n") + "\nls /tmp/inbash/c >/dev/null 2>&1; echo ls-c:$?",
    );
    expect(a.stdout.trim().split("\n")).toEqual([...paths.map((p) => `${p}:-`), "ls-c:1"]);
  });
});

describe("SEC-a: RPC attribution (RPCA stamped by the root relay)", () => {
  it("an agent RPC is attributed to its run, whatever INBASH_PROC says; an app RPC keeps RPCQ", async () => {
    calls.length = 0;
    const a = await agent("INBASH_PROC=forged inbash store get ns k1; echo rc=$?");
    expect(a.stdout).toContain("rc=0");
    const id = calls.find((c) => "key" in c.rpc && c.rpc.key === "k1");
    expect(id?.run).toMatch(/^t[0-9]+$/);
    expect(id?.from).toBe(id?.run);
    expect(a.stdout).toContain(`run=${id?.run} from=${id?.run} key=k1`);
    const r = await app("inbash store get ns k2");
    expect(r.stdout).toContain("run=- from=t");
  });

  it("FORGED-FRAME: run A cannot inject an RPC or EXIT for run B, nor read B's channel, reply or output", async () => {
    calls.length = 0;
    let open = (): void => {};
    gates.set("kb", new Promise<void>((res) => (open = res)));
    // B: one CLI blocked on a gated reply; prints its run id and CLI pid.
    const b = m.guest.spawn({
      id: "secb",
      trust: "agent",
      command: script("inbash store get ns kb > /tmp/b.out & echo $!; wait; echo b-done; cat /tmp/b.out"),
    });
    let bOut = "";
    b.onOutput((s, bytes) => {
      if (s === "stdout") bOut += Buffer.from(bytes).toString();
    });
    let bExit = false;
    void b.exit.then(() => (bExit = true));
    const t0 = Date.now();
    while (!calls.some((c) => "key" in c.rpc && c.rpc.key === "kb") && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 100));
    const bCall = calls.find((c) => "key" in c.rpc && c.rpc.key === "kb");
    expect(bCall?.run).toBe("secb");
    const pidB = bOut.trim().split("\n")[0];
    expect(pidB).toMatch(/^[0-9]+$/);
    const CB = "/tmp/inbash/c/secb";
    // Control: B's channel and reply paths exist (the denials below are permissions, not absence).
    const ctl = await app(`stat -c '%U:%G %a' ${CB}; ls ${CB} | grep -c '^q$'`);
    expect(ctl.stdout.trim().split("\n")).toEqual([expect.stringMatching(/^root:inb[0-9]+ 2750$/), "1"]);
    // A: a hostile agent run.
    const a = await agent(
      [
        `echo "${pidB} 10" > ${CB}/q 2>/dev/null; echo q-other:$?`,
        `ls ${CB} >/dev/null 2>&1; echo ls-other:$?`,
        `cat ${CB}/${pidB}.n >/dev/null 2>&1; echo n-other:$?`,
        `cat ${CB}/cmd.sh >/dev/null 2>&1; echo cmd-other:$?`,
        `cat /tmp/inbash/p/secb/out >/dev/null 2>&1; echo out-other:$?`,
        `kill -0 ${pidB} 2>/dev/null; echo kill-other:$?`,
        `[ -d /proc/${pidB} ]; echo proc-other:$?`,
        // B's CLI pid written into A's own queue: the relay drops it (owner check).
        `echo "${pidB} 10" > $INBASH_CHAN/q; echo q-own:$?`,
        // A fake EXIT for B on A's stdout/stderr: framed as A's output, never parsed.
        `printf '\\036INB1 EXIT secb 0\\n'; printf '\\036INB1 EXIT secb 0\\n' >&2`,
        // Same-uid forgery inside A: re-queue A's own CLI. Only A's calls are affected.
        `inbash store get ns ka & p=$!; sleep 1; echo "$p 5" > $INBASH_CHAN/q; wait $p; echo ka:$?`,
        "sleep 2",
      ].join("\n"),
    );
    const lines = a.stdout.split("\n");
    for (const k of ["q-other", "ls-other", "n-other", "cmd-other", "out-other", "kill-other", "proc-other"]) expect(lines).toContain(`${k}:1`);
    expect(lines).toContain("q-own:0");
    expect(lines).toContain("ka:0");
    // Every kb call is B's; A's calls are all stamped A; B has not exited.
    const runA = calls.find((c) => "key" in c.rpc && c.rpc.key === "ka")?.run;
    expect(runA).toMatch(/^t[0-9]+$/);
    expect(calls.filter((c) => "key" in c.rpc && c.rpc.key === "kb").map((c) => c.run)).toEqual(["secb"]);
    expect(calls.filter((c) => "key" in c.rpc && c.rpc.key === "ka").every((c) => c.run === runA)).toBe(true);
    expect(a.stdout).not.toContain("key=kb");
    expect(bExit).toBe(false);
    open();
    const e = await b.exit;
    expect(e.exitCode).toBe(0);
    expect(bOut).toContain("run=secb from=secb key=kb");
    gates.delete("kb");
  }, 120_000);
});

describe("SEC-a2: /tmp and /proc isolation", () => {
  it("a concurrent agent run cannot read another run's /tmp or $TMPDIR files nor see its pids; leftovers go at run end", async () => {
    await app("rm -f /tmp/secgo");
    // B: writes into the shared /tmp and its private $TMPDIR, then waits for the go file.
    const b = m.guest.spawn({
      id: "sect2",
      trust: "agent",
      command: script('echo s > /tmp/secb2.x; echo s > "$TMPDIR/y"; echo "$TMPDIR"; echo $$; while [ ! -e /tmp/secgo ]; do sleep 0.2; done'),
    });
    let bOut = "";
    b.onOutput((s, bytes) => {
      if (s === "stdout") bOut += Buffer.from(bytes).toString();
    });
    const t0 = Date.now();
    while (bOut.trim().split("\n").length < 2 && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 100));
    const [tmpB, pidB] = bOut.trim().split("\n");
    expect(tmpB).toMatch(/^\/tmp\/inbash\/c\/sect2\/tmp$/);
    expect(pidB).toMatch(/^[0-9]+$/);
    // Control: the files and pid exist (root sees them), so the denials below are not absence.
    const ctl = await app(`cat /tmp/secb2.x ${tmpB}/y; [ -d /proc/${pidB} ]; echo proc:$?`);
    expect(ctl.stdout.trim().split("\n")).toEqual(["s", "s", "proc:0"]);
    const a = await agent(
      [
        "cat /tmp/secb2.x >/dev/null 2>&1; echo tmp:$?",
        `cat ${tmpB}/y >/dev/null 2>&1; echo tmpdir:$?`,
        `ls ${tmpB} >/dev/null 2>&1; echo lsdir:$?`,
        `[ "$TMPDIR" != "${tmpB}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; echo own:$?`,
        `[ -d /proc/${pidB} ]; echo proc:$?`,
        `ls /proc | grep -cx ${pidB}`,
        `cat /proc/${pidB}/cmdline >/dev/null 2>&1; echo cmdline:$?`,
        "ls /proc | grep -cx $$",
        "echo me > /tmp/seca2.x; ls -l /tmp/seca2.x | cut -c1-10",
      ].join("\n"),
    );
    expect(a.stdout.trim().split("\n")).toEqual(["tmp:1", "tmpdir:1", "lsdir:1", "own:0", "proc:1", "0", "cmdline:1", "1", "-rw-------"]);
    await app("touch /tmp/secgo");
    expect((await b.exit).exitCode).toBe(0);
    // Both runs ended: their /tmp files and private TMPDIRs are gone (after the uid sweep).
    const after = await app(`i=0; while [ -e ${tmpB} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; ls /tmp/secb2.x /tmp/seca2.x 2>/dev/null | wc -l; [ -e ${tmpB} ]; echo tmpB:$?; rm -f /tmp/secgo`);
    expect(after.stdout.trim().split("\n")).toEqual(["0", "tmpB:1"]);
  }, 120_000);
});

describe("SEC-a3: the relay never opens an agent fd", () => {
  it("O_PATH on /dev/ttyS0 at fd 7 + a forged header: root never reads serial; control lines still reach the main loop", async () => {
    calls.length = 0;
    // The old relay dd'd /proc/<pid>/fd/7 as root: this would reopen ttyS0 and eat host lines.
    const atk = m.guest.spawn({
      id: "secop",
      trust: "agent",
      command: script(`${HELPER} opath /dev/ttyS0 /bin/sh -c 'echo "$$ 100" > "$INBASH_CHAN/q"; sleep 3'; echo atk:$?`),
    });
    let atkOut = "";
    atk.onOutput((s, bytes) => {
      if (s === "stdout") atkOut += Buffer.from(bytes).toString();
    });
    for (let k = 0; k < 3; k++) expect((await app(`echo alive${k}`)).stdout.trim()).toBe(`alive${k}`);
    // A real CLI with an O_PATH fd 7 still works (its request travels in-band).
    const a = await agent(`${HELPER} opath /dev/ttyS0 /usr/bin/inbash store get ns kop; echo rc=$?; printf 'v%.0s' $(seq 3) | inbash store set ns kin; echo set=$?`);
    expect(a.stdout).toContain("key=kop");
    expect(a.stdout).toContain("rc=0");
    expect(a.stdout).toContain("set=0");
    const e = await atk.exit;
    expect(e.exitCode).toBe(0);
    expect(atkOut).toContain("atk:0");
    expect((await app("echo after")).stdout.trim()).toBe("after");
    expect(calls.filter((c) => c.run === "secop")).toEqual([]);
  }, 120_000);
});

describe("SEC-a: cleanup and cost", () => {
  it("after an agent run ends, no process of its uid remains (setsid and double-fork escapees too)", async () => {
    const a = await agent("setsid sh -c 'sleep 300' </dev/null >/dev/null 2>&1 & (sleep 301 </dev/null >/dev/null 2>&1 &); sleep 0.3; id -un");
    const u = a.stdout.trim();
    expect(u).toMatch(/^inb[0-9]+$/);
    // Processes are swept before EXIT; the uid is freed just after it (once the run's
    // temp files are deleted), so wait a bounded moment for the uid file.
    // Zombies (killed, not yet reaped by init) are dead: count live processes only.
    const r = await app(`ps -o user,stat | awk -v u=${u} '$1==u && $2 !~ /^Z/' | wc -l; i=0; while [ -e /tmp/inbash/uid/${u} ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; ls /tmp/inbash/uid | grep -cx ${u}`);
    expect(r.stdout.trim().split("\n")).toEqual(["0", "0"]);
  });

  it("fork bomb: capped (ulimit -u 128 -n 256, pids.max 128); run end leaves no process of the uid, or quarantines it", async () => {
    // Fork-free waits inside the run (the bomb may exhaust the uid's process slots).
    const a = await agent(
      'id -un; ulimit -u; ulimit -n; b() { b & b & wait; }; (b) >/dev/null 2>&1 & read -t 4 -r _ <> "$INBASH_CHAN/w"; echo bombed',
    );
    const [u, nproc, nofile, bombed] = a.stdout.trim().split("\n");
    expect(u).toMatch(/^inb[0-9]+$/);
    expect([nproc, nofile, bombed]).toEqual(["128", "256", "bombed"]);
    const r = await app(
      `ps -o user,stat | awk -v u=${u} '$1==u && $2 !~ /^Z/' | wc -l; cat /sys/fs/cgroup/${u}/pids.max; head -1 /sys/fs/cgroup/${u}/cgroup.events; f=/tmp/inbash/uid/${u}; i=0; while [ -e $f ] && ! grep -q '^q ' $f && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; cat $f 2>/dev/null || echo free; ps -o user,stat | awk -v u=${u} '$1==u' | wc -l`,
    );
    const [n, pmax, ev, state, zombies] = r.stdout.trim().split("\n");
    expect(n).toBe("0");
    expect(pmax).toBe("128");
    expect(ev).toBe("populated 0");
    expect(state).toMatch(/^(free|q t[0-9]+)$/);
    console.log(`SEC fork bomb: uid ${state}, ${zombies} zombie(s) left for init`);
  }, 120_000);

  it("SysV shm/msg/sem and a POSIX mqueue made by a run are removed at run end", async () => {
    const a = await agent(`id -u; ${HELPER} ipc; echo ipc:$?; ls /dev/mqueue | grep -cx secq`);
    const [uid, ipc, mq] = a.stdout.trim().split("\n");
    expect([ipc, mq]).toEqual(["ipc:0", "1"]);
    const u = `inb${Number(uid) - 10000}`;
    // The uid is freed after its IPC objects and files are gone.
    const r = await app(
      `i=0; while [ -e /tmp/inbash/uid/${u} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; ` +
        `awk 'FNR>1 && ($8==${uid} || $10==${uid})' /proc/sysvipc/shm /proc/sysvipc/msg | wc -l; ` +
        `awk 'FNR>1 && ($5==${uid} || $7==${uid})' /proc/sysvipc/sem | wc -l; ls /dev/mqueue | grep -cx secq`,
    );
    expect(r.stdout.trim().split("\n")).toEqual(["0", "0", "0"]);
  }, 60_000);

  it("files the run left outside /tmp are deleted at run end; a planted symlink is removed, never followed", async () => {
    await app("echo keep > /etc/secvictim; chmod 644 /etc/secvictim");
    const a = await agent(
      [
        "id -u",
        "echo x > /var/tmp/secleft; mkdir /var/tmp/secd; echo y > /var/tmp/secd/f",
        "ln -s /etc/secvictim /tmp/seclnk; ln -s /etc /var/tmp/secdirlnk",
        "ls -d /var/tmp/secleft /var/tmp/secd/f /tmp/seclnk /var/tmp/secdirlnk | wc -l",
      ].join("\n"),
    );
    const [uid, n] = a.stdout.trim().split("\n");
    expect(n).toBe("4");
    const u = `inb${Number(uid) - 10000}`;
    const r = await app(
      `i=0; while [ -e /tmp/inbash/uid/${u} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; ` +
        "for f in /var/tmp/secleft /var/tmp/secd /tmp/seclnk /var/tmp/secdirlnk; do [ -e $f ] || [ -L $f ]; echo $?; done; " +
        "cat /etc/secvictim; [ -s /etc/passwd ]; echo passwd:$?; rm -f /etc/secvictim",
    );
    expect(r.stdout.trim().split("\n")).toEqual(["1", "1", "1", "1", "keep", "passwd:0"]);
  }, 60_000);

  it("PEND: a run has at most 4 RPCs in flight; a 5th waits, and another run's RPC is not starved", async () => {
    calls.length = 0;
    let open = (): void => {};
    gates.set("gp", new Promise<void>((res) => (open = res)));
    const a = m.guest.spawn({
      id: "secp",
      trust: "agent",
      command: script("for i in 1 2 3 4 5 6; do inbash store get ns gp >/dev/null & done; wait; echo all-done"),
    });
    let aOut = "";
    a.onOutput((s, bytes) => {
      if (s === "stdout") aOut += Buffer.from(bytes).toString();
    });
    const gp = (): number => calls.filter((c) => "key" in c.rpc && c.rpc.key === "gp").length;
    const t0 = Date.now();
    while (gp() < 4 && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 3000));
    expect(gp()).toBe(4);
    const b = await agent("inbash store get ns kq; echo rc=$?");
    expect(b.stdout).toContain("key=kq");
    expect(b.stdout).toContain("rc=0");
    open();
    expect((await a.exit).exitCode).toBe(0);
    expect(aOut).toContain("all-done");
    expect(gp()).toBe(6);
    gates.delete("gp");
  }, 90_000);

  it("tmpfs caps: /tmp and $D 25% of RAM, a run's channel 12m; a run that fills /tmp and its TMPDIR does not starve another run", async () => {
    await app("rm -f /tmp/secgo3");
    const a = m.guest.spawn({
      id: "secf",
      trust: "agent",
      command: script(
        // fallocate in 4m steps until ENOSPC (dd of 64m through v86 is too slow).
        'i=0; while fallocate -l 4m /tmp/secfill.$i 2>/dev/null; do i=$((i+1)); done; ' +
          'i=0; while fallocate -l 4m "$TMPDIR/fill.$i" 2>/dev/null; do i=$((i+1)); done; ' +
          'df -k /tmp "$TMPDIR" /tmp/inbash | awk \'NR>1{print $2}\'; echo filled; while [ ! -e /tmp/secgo3 ]; do sleep 0.2; done',
      ),
    });
    let aOut = "";
    a.onOutput((s, bytes) => {
      if (s === "stdout") aOut += Buffer.from(bytes).toString();
    });
    const t0 = Date.now();
    while (!aOut.includes("filled") && Date.now() - t0 < 60_000) await new Promise((r) => setTimeout(r, 100));
    const [tmpK, chanK, dK, filled] = aOut.trim().split("\n");
    expect(filled).toBe("filled");
    expect(Number(tmpK)).toBeLessThan(40_000);
    expect(chanK).toBe("12288");
    expect(Number(dK)).toBeLessThan(40_000);
    const b = await agent('inbash store get ns kf; echo rc=$?; echo z > "$TMPDIR/z" && echo tmpdir-ok');
    expect(b.stdout).toContain("key=kf");
    expect(b.stdout).toContain("rc=0");
    expect(b.stdout).toContain("tmpdir-ok");
    await app("touch /tmp/secgo3");
    expect((await a.exit).exitCode).toBe(0);
    const after = await app("i=0; while [ -e /tmp/inbash/c/secf ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; ls /tmp/secfill.* 2>/dev/null | wc -l; rm -f /tmp/secgo3");
    expect(after.stdout.trim()).toBe("0");
  }, 120_000);

  it("su overhead per spawn (reported)", async () => {
    await agent("true");
    await app("true");
    const N = 5;
    let ag = 0;
    let ap = 0;
    for (let k = 0; k < N; k++) {
      ag += (await agent("true")).ms;
      ap += (await app("true")).ms;
    }
    console.log(`SEC su overhead: agent ${(ag / N).toFixed(0)} ms vs app ${(ap / N).toFixed(0)} ms per spawn (+${((ag - ap) / N).toFixed(0)} ms)`);
    expect(ag / N).toBeLessThan(ap / N + 3000);
  }, 120_000);
});
