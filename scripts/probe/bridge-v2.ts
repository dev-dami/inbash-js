// Probe A2: bulk-path throughput and guest security facts on real v86 (one boot).
//   node scripts/probe/bridge-v2.ts            (Node 24 strips types; needs images/alpine/dist or INBASH_DIST)
// Prints one JSON line per step. Measures, for 1 MiB of random bytes:
//   serial-resc   host->guest over serial0 with today's RESC protocol (base64, 32 KiB chunks, ACK each)
//   hvc0-in       host->guest raw over virtio-console port 0 (/dev/hvc0, a tty)
//   vport-in      host->guest raw over virtio-console port 1 (/dev/vport0p1, a plain char device)
//   vport-in-framed  same, guest reads a header line with sh `read` then dd (the bridge v2 reader shape)
//   vport-out     guest->host raw over port 1
// v86 drops input when the guest has posted no receive buffer and truncates to the
// buffer size, so the host sends <=4 KiB per buffer and waits while the queue is empty.
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createV86Driver } from "../../packages/inbash/src/kernel/v86-driver.ts";
import { agentGuest } from "../../packages/inbash/src/kernel/guest.ts";
import type { ImageManifest, ResolvedImage } from "../../packages/inbash/src/rootfs/image.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DIST = process.env.INBASH_DIST ?? join(ROOT, "images/alpine/dist");
const MIB = 1024 * 1024;

function distImage(dir: string): ResolvedImage {
  if (!existsSync(join(dir, "manifest.json"))) throw new Error(`no image at ${dir}`);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as ImageManifest;
  return {
    manifest,
    load: async (a) => {
      const b = readFileSync(join(dir, a.path));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}

type Emu = {
  bus: { send: (name: string, data: unknown) => void };
  add_listener: (name: string, fn: (d: Uint8Array) => void) => void;
  v86: { cpu: { devices: { virtio_console: { virtio: { queues: { has_request: () => boolean; count_requests: () => number }[] } } } } };
};
let emu: Emu | null = null;
const req = createRequire(join(ROOT, "packages/inbash/package.json"));
const loadV86 = async () => {
  const m = (await import(pathToFileURL(req.resolve("v86")).href)) as { V86: new (o: unknown) => object };
  class Captured extends m.V86 {
    constructor(o: unknown) {
      super(o);
      emu = this as unknown as Emu;
    }
  }
  return { V86: Captured } as never;
};

const md5 = (b: Uint8Array): string => createHash("md5").update(b).digest("hex");
const T0 = performance.now();
const out = (o: Record<string, unknown>): void => console.log(JSON.stringify({ t: Math.round(performance.now() - T0), ...o }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const driver = createV86Driver({ loadV86 });
const guest = agentGuest(driver);
let seq = 0;
async function run(src: string, timeoutMs = 30_000) {
  const t0 = performance.now();
  const h = guest.spawn({ id: `p${++seq}`, command: { kind: "script", template: [src], args: [] } });
  const o: Uint8Array[] = [];
  const e: Uint8Array[] = [];
  h.onOutput((s, b) => (s === "stdout" ? o : e).push(b));
  const exit = await Promise.race([h.exit, sleep(timeoutMs).then(() => ({ exitCode: -1, signal: null, reason: "probe-timeout" }))]);
  return { exit, ms: Math.round(performance.now() - t0), stdout: Buffer.concat(o).toString(), stderr: Buffer.concat(e).toString(), pid: h.pid };
}

/** Send `data` on console port `port`, one <=4 KiB buffer at a time, waiting while the guest has none posted. */
async function portSend(port: number, data: Uint8Array): Promise<{ waits: number }> {
  const q = emu!.v86.cpu.devices.virtio_console.virtio.queues[port === 0 ? 0 : 2 * port + 2]!;
  let waits = 0;
  const deadline = performance.now() + 15_000;
  for (let i = 0; i < data.length; ) {
    if (performance.now() > deadline) throw new Error(`port ${port}: stalled after ${i} bytes (no receive buffer)`);
    if (!q.has_request()) {
      waits++;
      await sleep(1);
      continue;
    }
    const n = Math.min(4096, data.length - i);
    emu!.bus.send(`virtio-console${port}-input-bytes`, data.subarray(i, i + n));
    i += n;
  }
  return { waits };
}

const t0 = performance.now();
await driver.boot({ image: distImage(DIST), memoryBytes: 128 * MIB, network: { mode: "gateway" } });
const hs = await guest.handshake("cold", 60_000);
out({ step: "boot", ms: Math.round(performance.now() - t0), agent: hs.agentVersion });

// --- facts: devices, applets, users ---
const facts = await run(
  [
    "uname -r; id",
    "ls -l /dev/hvc* /dev/ttyS0 /dev/vport* 2>&1",
    "dd if=/dev/vport0p1 of=/dev/null count=0 2>&1 | head -n 1; dd if=/dev/hvc1 of=/dev/null count=0 2>&1 | head -n 1",
    "for f in /sys/class/virtio-ports/*/name; do echo \"$f=$(cat $f)\"; done",
    "echo applets: $(busybox --list | grep -xE 'su|setpriv|chpst|setuidgid|envuidgid|adduser|addgroup|deluser|unshare|nsenter|chroot|timeout|flock|nc|mkfifo|ulimit|prlimit|runuser|sudo|doas|login|passwd|inotifyd' | tr '\\n' ' ')",
    "echo ulimit-u=$(ulimit -u 2>&1) ulimit-n=$(ulimit -n 2>&1)",
    "ls -l /bin/su /usr/bin/setpriv /sbin/setpriv 2>&1 | head -n 3",
    "ls /proc/self/ns 2>&1 | tr '\\n' ' '; echo",
    "grep -c . /etc/passwd; grep -E '^(nobody|guest)' /etc/passwd",
  ].join("\n"),
);
out({ step: "facts", ...facts, pid: undefined });

const sec = await run(
  [
    "adduser -D -H -s /bin/sh -u 1000 agent 2>&1; echo adduser=$?",
    "id agent",
    "su -s /bin/sh agent -c 'id' 2>&1; echo su=$?",
    "chpst -u :1001:1001 id 2>&1; echo chpst=$?",
    "setpriv --reuid=1002 --regid=1002 --clear-groups id 2>&1; echo setpriv=$?",
    "mkdir -p /tmp/sec && chmod 700 /tmp/sec && mkfifo /tmp/sec/f && chmod 600 /tmp/sec/f && ls -ld /tmp/sec /tmp/sec/f",
    "su -s /bin/sh agent -c 'echo x > /tmp/sec/f' 2>&1; echo agent-write-root-fifo=$?",
    "ls -l /tmp/inbash/out.fifo /dev/hvc0",
    "su -s /bin/sh agent -c 'test -w /tmp/inbash/out.fifo && echo fifo-writable || echo fifo-not-writable; test -w /dev/hvc0 && echo hvc-writable || echo hvc-not-writable'",
    "a=$(date +%s); i=0; while [ $i -lt 10 ]; do su -s /bin/sh agent -c true; i=$((i+1)); done; b=$(date +%s); echo su10=$((b-a))s",
    "a=$(date +%s); i=0; while [ $i -lt 10 ]; do sh -c true; i=$((i+1)); done; b=$(date +%s); echo sh10=$((b-a))s",
  ].join("\n"),
);
out({ step: "security", ...sec, pid: undefined });

// PROBE_PORT1=/dev/hvc1 measures port 1 through its tty (v86 may announce ports 1-3 as console ports).
const PORT1 = process.env.PROBE_PORT1 ?? "/dev/vport0p1";
const vport = facts.stdout.includes(PORT1) ? PORT1 : null;
// A tty resets termios on last close: hold it open on fd 3, then set raw -echo on that fd.
const prep = (dev: string): string => (dev.startsWith("/dev/hvc") && dev !== "/dev/hvc0" ? `exec 3<>${dev}; stty raw -echo <&3; ` : "");
const data = new Uint8Array(randomBytes(MIB));
const want = md5(data);

// --- serial host->guest, today's RESC path ---
try {
  const b64 = Buffer.from(data).toString("base64");
  const CH = 32 * 1024;
  let acked = 0;
  let waiters: (() => void)[] = [];
  let buf = "";
  const off = driver.onSerial((c) => {
    buf += c;
    let m: RegExpExecArray | null;
    const re = /ACK r999/g;
    while ((m = re.exec(buf)) !== null) {
      acked++;
      waiters.splice(0).forEach((w) => w());
    }
    buf = buf.slice(buf.lastIndexOf("\n") + 1);
  });
  const ts = performance.now();
  for (let i = 0, k = 0; i < b64.length; i += CH, k++) {
    const part = b64.slice(i, i + CH);
    const last = i + CH >= b64.length ? 1 : 0;
    driver.serialWrite(`RESC 999 ${part.length} ${last}\n${part}`);
    while (acked <= k) await new Promise<void>((r) => waiters.push(r));
  }
  const ms = Math.round(performance.now() - ts);
  off();
  const chk = await run("base64 -d < /tmp/inbash/rpc/999.res | md5sum; rm -f /tmp/inbash/rpc/999.res");
  out({ step: "serial-resc", bytes: MIB, ms, kibps: Math.round(1024 / (ms / 1000)), ok: chk.stdout.startsWith(want) });
} catch (e) {
  out({ step: "serial-resc", error: String(e) });
}

// --- console ports host->guest ---
async function inbound(step: string, port: number, dev: string, framed: boolean) {
  try {
    const reader =
      prep(dev) +
      (framed
        ? `exec 0<${dev}; read -r h; set -- $h; dd of=/tmp/in bs=65536 iflag=fullblock,count_bytes count=$2 2>/tmp/dd.err; md5sum /tmp/in; cat /tmp/dd.err`
        : `dd if=${dev} of=/tmp/in bs=65536 iflag=fullblock,count_bytes count=${MIB} 2>/tmp/dd.err; md5sum /tmp/in; cat /tmp/dd.err`);
    const p = run(reader);
    await sleep(400); // let dd open the device; extra bytes before that wait in posted buffers
    const ts = performance.now();
    const payload = framed ? Buffer.concat([Buffer.from(`B ${MIB}\n`), data]) : data;
    const { waits } = await portSend(port, payload);
    const sentMs = Math.round(performance.now() - ts);
    const r = await p;
    out({ step, bytes: MIB, sentMs, totalMs: r.ms - 400, waits, ok: r.stdout.startsWith(want), dev, out: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 200), exit: r.exit });
  } catch (e) {
    out({ step, error: String(e) });
  }
}
await inbound("hvc0-in", 0, "/dev/hvc0", false);
if (vport) {
  await inbound("vport-in", 1, vport, false);
  await inbound("vport-in-framed", 1, vport, true);
  // --- port 1 guest->host ---
  try {
    let got = 0;
    let tLast = 0;
    emu!.add_listener("virtio-console1-output-bytes", (b) => {
      got += b.length;
      tLast = performance.now();
    });
    const ts = performance.now();
    const r = await run(`${prep(vport)}dd if=/tmp/in of=${vport} bs=65536 2>&1`);
    out({ step: "vport-out", dev: vport, bytes: got, ms: Math.round(tLast - ts), procMs: r.ms, stderr: r.stdout.slice(0, 200) });
  } catch (e) {
    out({ step: "vport-out", error: String(e) });
  }
} else out({ step: "vport", error: "no /dev/vport0p1" });

const jq = await run("a=$(date +%s%N 2>/dev/null); jq -n 1 >/dev/null; b=$(date +%s%N 2>/dev/null); echo jq-start-ns=$((b-a))");
out({ step: "jq", stdout: jq.stdout.trim() });
out({ step: "stats", ...guest.stats() });
await driver.destroy();
process.exit(0);
