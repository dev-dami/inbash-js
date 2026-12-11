/**
 * runConformance(adapterFactory, options): the one suite every KernelAdapter must pass
 * (ARCHITECTURE.md §4a). Each capability group boots its own machine and runs only when
 * the adapter declares that capability; a group whose capability is false is registered
 * as skipped through the required `skip` (so it shows as skipped, never as a pass).
 *
 * Framework-neutral: pass your runner's describe/it/beforeAll/afterAll (vitest, jest),
 * so @dev-dami/inbash/testing never depends on a test framework.
 *
 * Fixture programs: the processes and signals groups use argv commands only (`echo`,
 * `false`, `cat`, `sleep`), so argv-only adapters (posix false) can run them. The posix,
 * users, snapshots and rpc groups use a POSIX shell and BusyBox tools. `conformanceScripts()`
 * returns every fixture with its expected result, for scripting a TestGuest.
 */
import { argv, script, withOptions, type Command } from "../core/command.ts";
import { ControllerError, type Unsubscribe } from "../core/controller.ts";
import type { AdapterBootOptions, Capabilities, GuestSession, KernelAdapter } from "../kernel/adapter.ts";
import type { GuestNetwork } from "../kernel/driver.ts";
import type { GuestExit, GuestRpcCall } from "../kernel/guest.ts";
import type { Scripted } from "./index.ts";

/** Creates a fresh, un-booted adapter. Called once per group (twice for snapshots) and once to read caps. */
export type AdapterFactory = () => KernelAdapter;

export interface ConformanceTestApi {
  readonly describe: (name: string, body: () => void) => void;
  readonly it: (name: string, body: () => Promise<void>, timeoutMs?: number) => void;
  readonly beforeAll: (body: () => Promise<void>, timeoutMs?: number) => void;
  readonly afterAll: (body: () => Promise<void>, timeoutMs?: number) => void;
  /**
   * Required (e.g. vitest `describe.skip`): a group whose capability is false is
   * registered through it, so the runner reports it as skipped, never as a pass.
   */
  readonly skip: (name: string, body: () => void) => void;
}

export interface ConformanceOptions {
  readonly test: ConformanceTestApi;
  /** Boot options for every group (network is overridden by the networking groups). */
  readonly boot: () => AdapterBootOptions | Promise<AdapterBootOptions>;
  /** Host->guest bulk floor. Default 1 MiB/s (bridge v2 target: 1 MiB < 1 s). */
  readonly bulkFloorBytesPerSecond?: number;
  /** The networking "fetch" group runs only with a URL the guest can GET. */
  readonly fetchUrl?: string;
  /** Per test and hook. Default 180 s (cold boots). */
  readonly timeoutMs?: number;
}

const MiB = 1024 * 1024;
const BIG = 64 * 1024;

/** Fixtures: command + what a correct kernel returns. Single source for the suites and conformanceScripts(). */
const F = {
  echo: { command: argv("echo", "hi"), response: { stdout: "hi\n" } },
  fail: { command: argv("false"), response: { exitCode: 1 } },
  stdin: { command: withOptions(argv("cat"), { stdin: "conformance stdin\n" }), response: { stdout: "conformance stdin\n" } },
  a: { command: argv("echo", "a"), response: { stdout: "a\n" } },
  b: { command: argv("echo", "b"), response: { stdout: "b\n" } },
  missing: { command: argv("inbash-conformance-no-such-program"), response: { exitCode: 127, stderr: "not found\n" } },
  sleep2: { command: argv("sleep", "2"), response: { durationMs: 2000 } },
  hang: { command: argv("sleep", "30"), response: { hang: true } },
  streams: { command: script("echo out; echo err >&2"), response: { stdout: "out\n", stderr: "err\n" } },
  pipe: { command: script("printf 'a\\nb\\nc\\n' | wc -l"), response: { stdout: "3\n" } },
  big: { command: script(`head -c ${BIG} /dev/zero | tr '\\0' a`), response: { stdout: "a".repeat(BIG) } },
  fifo: {
    command: script("rm -f /tmp/conformance-fifo; mkfifo /tmp/conformance-fifo; (echo via-fifo > /tmp/conformance-fifo &); cat /tmp/conformance-fifo; rm -f /tmp/conformance-fifo"),
    response: { stdout: "via-fifo\n" },
  },
  markWrite: { command: script("echo snap-ok > /tmp/conformance-marker"), response: {} },
  markRead: { command: argv("cat", "/tmp/conformance-marker"), response: { stdout: "snap-ok\n" } },
  uidRoot: { command: argv("id", "-u"), response: { stdout: "0\n" } },
  uidOther: { command: argv("su", "-s", "/bin/sh", "nobody", "-c", "id -u"), response: { stdout: "65534\n" } },
  rpc: {
    command: argv("inbash", "store", "get", "conformance", "k"),
    response: { stdout: "v-conformance\n", rpc: { call: "store.get", ns: "conformance", key: "k" } },
  },
} satisfies Record<string, { readonly command: Command; readonly response: Scripted }>;

/** Every fixture with the response a correct kernel gives; script a TestGuest with these. */
export function conformanceScripts(): readonly { readonly command: Command; readonly response: Scripted }[] {
  return Object.values(F);
}

interface Ran {
  readonly id: string;
  readonly pid: number;
  readonly exit: GuestExit;
  readonly stdout: string;
  readonly stderr: string;
}

let seq = 0;
const nextId = (): string => `k${(++seq).toString(36)}${Date.now().toString(36)}`;

function fail(message: string): never {
  throw new Error(`conformance: ${message}`);
}

function equal(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) fail(`${what}: expected ${e}, got ${a}`);
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`conformance: ${what} took over ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function rejectsUnsupported(promise: Promise<unknown>, what: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ControllerError) || error.code !== "unsupported") fail(`${what}: expected ControllerError("unsupported"), got ${String(error)}`);
}

/** Spawn, collect both streams (checking offsets are contiguous), await exit. */
function start(
  session: GuestSession,
  command: Command,
  id = nextId(),
): { readonly id: string; readonly pid: Promise<number>; readonly done: Promise<Ran> } {
  const handle = session.guest.spawn({ id, command });
  const parts: Record<"stdout" | "stderr", Uint8Array[]> = { stdout: [], stderr: [] };
  const next = { stdout: 0, stderr: 0 };
  let offsetError: Error | null = null;
  handle.onOutput((stream, bytes, offset) => {
    if (offset !== next[stream]) offsetError ??= new Error(`conformance: ${stream} offset ${offset}, expected ${next[stream]}`);
    next[stream] = offset + bytes.byteLength;
    parts[stream].push(bytes);
  });
  const text = (chunks: Uint8Array[]): string => {
    const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    return new TextDecoder().decode(all);
  };
  const done = (async (): Promise<Ran> => {
    const [pid, exit] = await Promise.all([handle.pid, handle.exit]);
    if (offsetError) throw offsetError;
    return { id, pid, exit, stdout: text(parts.stdout), stderr: text(parts.stderr) };
  })();
  return { id, pid: handle.pid, done };
}

const run = (session: GuestSession, command: Command, ms = 60_000): Promise<Ran> => within(start(session, command).done, ms, "process");

async function expectRun(session: GuestSession, fixture: { readonly command: Command; readonly response: Scripted }, what: string): Promise<Ran> {
  const r = await run(session, fixture.command);
  equal(r.exit, { exitCode: fixture.response.exitCode ?? 0, signal: null }, `${what} exit`);
  if (fixture.response.stdout !== undefined) equal(r.stdout, fixture.response.stdout, `${what} stdout`);
  return r;
}

interface Group {
  adapter: KernelAdapter | null;
  session: GuestSession | null;
}

const NIC_MODES: readonly GuestNetwork[] = [{ mode: "gateway" }, { mode: "fetch" }, { mode: "wisp", url: "ws://127.0.0.1:9" }];

/** Register the conformance suite for one adapter. */
export function runConformance(factory: AdapterFactory, options: ConformanceOptions): void {
  const api = options.test;
  if (typeof api.skip !== "function") {
    throw new TypeError("runConformance: test.skip is required (e.g. vitest describe.skip) so an undeclared capability group reports as skipped, not passed");
  }
  const ms = options.timeoutMs ?? 180_000;
  const probe = factory();
  const caps: Capabilities = probe.caps;
  const title = `conformance: ${probe.name}`;

  const session = (g: Group): GuestSession => g.session ?? fail("no session (boot failed)");

  const group = (name: string, enabled: boolean, reason: string, body: (g: Group) => void, network?: GuestNetwork): void => {
    if (!enabled) {
      api.skip(`${name} (skipped: ${reason})`, () => api.it("not declared", async () => {}));
      return;
    }
    api.describe(name, () => {
      const g: Group = { adapter: null, session: null };
      api.beforeAll(async () => {
        g.adapter = factory();
        const boot = await options.boot();
        g.session = await g.adapter.boot(network ? { ...boot, network } : boot);
      }, ms);
      api.afterAll(async () => {
        await g.adapter?.destroy();
      }, ms);
      body(g);
    });
  };

  api.describe(title, () => {
    group("contract", true, "", (g) => {
      api.it("name is a non-empty string; caps are data", async () => {
        if (typeof probe.name !== "string" || probe.name === "") fail("name must be a non-empty string");
        for (const key of ["processes", "signals", "snapshots", "posix", "users", "bulk"] as const) {
          if (typeof caps[key] !== "boolean") fail(`caps.${key} must be a boolean`);
        }
        if (!Array.isArray(caps.networking)) fail("caps.networking must be an array of NIC modes");
      });
      api.it("boot handshakes cold with no orphans", async () => {
        const { handshake } = session(g);
        equal(handshake.via, "cold", "handshake.via");
        equal(handshake.orphans, [], "handshake.orphans");
        if (typeof handshake.agentVersion !== "string" || handshake.agentVersion === "") fail("handshake.agentVersion must be a non-empty string");
      });
      api.it("session.bulk is present exactly when caps.bulk", async () => {
        equal(session(g).bulk !== undefined, caps.bulk, "session.bulk present");
      });
      api.it("onDown returns an unsubscribe", async () => {
        const off: Unsubscribe = g.adapter!.onDown(() => {});
        if (typeof off !== "function") fail("onDown must return a function");
        off();
      });
      api.it("halt then run: the machine still runs commands", async () => {
        await g.adapter!.halt();
        await g.adapter!.run();
        await expectRun(session(g), F.echo, "echo after halt/run");
      }, ms);
      if (!caps.snapshots) {
        api.it("snapshots false: save and restore reject unsupported", async () => {
          await rejectsUnsupported(g.adapter!.save(), "save");
          await rejectsUnsupported(factory().restore({ ...(await options.boot()), state: new ArrayBuffer(8) }), "restore");
        });
      }
      for (const network of NIC_MODES.filter((n) => !caps.networking.includes(n.mode))) {
        api.it(`boot with undeclared NIC mode "${network.mode}" rejects unsupported`, async () => {
          await rejectsUnsupported(factory().boot({ ...(await options.boot()), network }), `boot ${network.mode}`);
        });
      }
    });

    group("processes", caps.processes, "caps.processes false", (g) => {
      api.it("argv echo: stdout, exit 0, a positive pid", async () => {
        const r = await expectRun(session(g), F.echo, "echo");
        if (!Number.isInteger(r.pid) || r.pid <= 0) fail(`pid ${r.pid} is not a positive integer`);
      });
      api.it("exit codes: false -> 1", async () => {
        await expectRun(session(g), F.fail, "false");
      });
      api.it("stdin is delivered and closed", async () => {
        await expectRun(session(g), F.stdin, "cat stdin");
      });
      api.it("an unknown program exits non-zero", async () => {
        const r = await run(session(g), F.missing.command);
        if (r.exit.exitCode === 0 || r.exit.signal !== null) fail(`unknown program: ${JSON.stringify(r.exit)}`);
      });
      api.it("two processes at once: distinct pids, own output", async () => {
        const [a, b] = await Promise.all([run(session(g), F.a.command), run(session(g), F.b.command)]);
        equal([a.stdout, b.stdout], ["a\n", "b\n"], "outputs");
        if (a.pid === b.pid) fail(`both processes got pid ${a.pid}`);
      });
    });

    group("signals", caps.signals, "caps.signals false", (g) => {
      api.it("STOP holds a process (its timed exit waits); CONT lets it finish", async () => {
        const p = start(session(g), F.sleep2.command);
        let exited = false;
        void p.done.then(() => (exited = true), () => (exited = true));
        // A signal may only be sent once the process has a pid (its process group exists).
        await within(p.pid, 15_000, "pid");
        await session(g).guest.signal(p.id, "STOP");
        await new Promise((resolve) => setTimeout(resolve, 2600));
        if (exited) fail("process exited while stopped");
        await session(g).guest.signal(p.id, "CONT");
        const r = await within(p.done, 15_000, "exit after CONT");
        equal(r.exit, { exitCode: 0, signal: null }, "exit after CONT");
      }, ms);
      for (const sig of ["TERM", "KILL"] as const) {
        api.it(`${sig} ends the process with signal ${sig}`, async () => {
          const p = start(session(g), F.hang.command);
          await within(p.pid, 15_000, "pid");
          await session(g).guest.signal(p.id, sig);
          const r = await within(p.done, 15_000, `exit after ${sig}`);
          equal(r.exit.signal, sig, `signal after ${sig}`);
          equal(r.exit.exitCode, null, `exitCode after ${sig}`);
        }, ms);
      }
    });

    group("posix", caps.posix, "caps.posix false", (g) => {
      api.it("stdout and stderr are separate streams", async () => {
        const r = await expectRun(session(g), F.streams, "streams");
        equal(r.stderr, "err\n", "stderr");
      });
      api.it("pipes", async () => {
        const r = await run(session(g), F.pipe.command);
        equal(r.stdout.trim(), "3", "wc -l of 3 lines");
      });
      api.it(`${BIG / 1024} KiB of stdout arrives byte-exact with contiguous offsets`, async () => {
        await expectRun(session(g), F.big, "big stdout");
      });
      api.it("FIFOs", async () => {
        await expectRun(session(g), F.fifo, "fifo");
      });
    });

    group("users", caps.users, "caps.users false", (g) => {
      api.it("default spawns run as uid 0; another uid exists and differs", async () => {
        await expectRun(session(g), F.uidRoot, "id -u");
        const other = await run(session(g), F.uidOther.command);
        equal(other.exit.exitCode, 0, "su nobody exit");
        if (other.stdout.trim() === "0" || other.stdout.trim() === "") fail(`su nobody ran as uid "${other.stdout.trim()}"`);
      });
    });

    group("snapshots", caps.snapshots, "caps.snapshots false", (g) => {
      api.it("save -> restore into a fresh adapter: handshake restored, guest state survives", async () => {
        await expectRun(session(g), F.markWrite, "write marker");
        const state = await g.adapter!.save();
        if (!(state instanceof ArrayBuffer) || state.byteLength === 0) fail("save must return a non-empty ArrayBuffer");
        await expectRun(session(g), F.echo, "echo after save");
        await g.adapter!.destroy();
        const fresh = factory();
        try {
          const restored = await fresh.restore({ ...(await options.boot()), state });
          equal(restored.handshake.via, "restored", "handshake.via");
          if (!Array.isArray(restored.handshake.orphans)) fail("handshake.orphans must be an array");
          await expectRun(restored, F.markRead, "read marker after restore");
        } finally {
          await fresh.destroy();
        }
      }, ms);
    });

    group(
      "rpc (networking: gateway)",
      caps.networking.includes("gateway"),
      'caps.networking lacks "gateway"',
      (g) => {
        api.it("a guest `inbash store get` reaches onRpc attributed to its process; the reply is its stdout", async () => {
          const calls: GuestRpcCall[] = [];
          const off = session(g).guest.onRpc(async (call) => {
            calls.push(call);
            return { ok: true, value: "v-conformance" };
          });
          try {
            const p = start(session(g), F.rpc.command);
            const r = await within(p.done, 60_000, "rpc process");
            equal(calls.map((c) => c.rpc), [F.rpc.response.rpc], "rpc calls");
            equal(calls[0]?.from, p.id, "rpc from");
            equal(r.exit, { exitCode: 0, signal: null }, "rpc exit");
            equal(r.stdout, F.rpc.response.stdout, "rpc stdout");
          } finally {
            off();
          }
        });
      },
      { mode: "gateway" },
    );

    group(
      "networking: fetch",
      caps.networking.includes("fetch") && options.fetchUrl !== undefined,
      caps.networking.includes("fetch") ? "no fetchUrl option" : 'caps.networking lacks "fetch"',
      (g) => {
        api.it("the guest GETs fetchUrl over its NIC", async () => {
          const r = await run(session(g), argv("wget", "-q", "-O", "-", options.fetchUrl!));
          equal(r.exit, { exitCode: 0, signal: null }, "wget exit");
        }, ms);
      },
      { mode: "fetch" },
    );

    group("bulk", caps.bulk, "caps.bulk false", (g) => {
      const floor = options.bulkFloorBytesPerSecond ?? MiB;
      api.it(`host->guest 1 MiB in 64 KiB writes at >= ${Math.round(floor / 1024)} KiB/s`, async () => {
        const bulk = session(g).bulk ?? fail("caps.bulk but no session.bulk");
        const chunk = new Uint8Array(64 * 1024).fill(0x61);
        const t0 = performance.now();
        for (let sent = 0; sent < MiB; sent += chunk.byteLength) await bulk.write(chunk);
        const seconds = (performance.now() - t0) / 1000;
        if (MiB / Math.max(seconds, 1e-6) < floor) fail(`bulk: 1 MiB took ${seconds.toFixed(2)} s, under the floor`);
      }, ms);
    });
  });
}
