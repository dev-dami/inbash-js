import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ControllerMachine } from "../../src/core/machine.ts";
import type { MachineDetail, Verb } from "../../src/core/controller.ts";
import { createDispatch } from "../../src/core/ops.ts";
import type { Dispatch, OpHandlers } from "../../src/core/ops.ts";
import { createState } from "../../src/core/state.ts";
import type { StateWriter } from "../../src/core/state.ts";
import { createMemoryDb } from "../../src/runtime/db/index.ts";
import type { Db } from "../../src/runtime/db/index.ts";
import { createNet } from "../../src/runtime/net/index.ts";
import type { Net } from "../../src/runtime/net/index.ts";
import type { NetPolicy } from "../../src/runtime/network.ts";

const DETAIL: MachineDetail = {
  phase: "ready",
  memoryBytes: 0,
  image: { id: "test", bytesFetched: 0, bytesTotal: null },
  bootMs: null,
  restoreMs: null,
  role: "leader",
};

/** The dispatch source: a machine controller with no work behind its verbs. */
class TestMachine extends ControllerMachine<"machine"> {
  constructor(state: StateWriter) {
    super(state, { id: "machine:main", kind: "machine", caps: { start: "boot", pause: "halt-cpu", resume: "run-cpu", cancel: "shutdown" }, label: "main", detail: DETAIL });
  }
  protected effect(_verb: Verb, _reason: string | null, _signal: AbortSignal): void {}
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface TestServer {
  readonly origin: string;
  readonly hits: (path: string) => number;
  readonly seen: Seen[];
  /** Paths whose response closed before it finished (client aborted). */
  readonly closed: string[];
  /** Body served by /counter, then bumped per hit. */
  readonly close: () => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export { sleep };

/** Routes: /hello, /slow (200 ms), /hang (never answers), /stream (30 x 1 KiB every 15 ms), /counter (v1, v2...), /echo,
 *  /redirect?to=<url>&status=302, /loop (redirects to itself), /binary (bytes 0..255). */
export async function startServer(): Promise<TestServer> {
  const counts = new Map<string, number>();
  const seen: Seen[] = [];
  const closed: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const query = new URL(req.url ?? "/", "http://x").searchParams;
    counts.set(path, (counts.get(path) ?? 0) + 1);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method ?? "", path, headers: req.headers, body });
      res.on("close", () => {
        if (!res.writableFinished) closed.push(path);
      });
      switch (path) {
        case "/hello":
          res.writeHead(200, { "content-type": "text/plain", "x-test": "1" }).end("hello");
          return;
        case "/slow":
          setTimeout(() => res.writeHead(200, { "content-type": "text/plain" }).end("slow"), 200);
          return;
        case "/hang":
          return;
        case "/stream": {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          let n = 0;
          const timer = setInterval(() => {
            if (res.destroyed) return clearInterval(timer);
            res.write("x".repeat(1024));
            if (++n === 30) {
              clearInterval(timer);
              res.end();
            }
          }, 15);
          return;
        }
        case "/counter":
          res.writeHead(200, { "content-type": "text/plain" }).end(`v${counts.get(path)}`);
          return;
        case "/redirect":
          res.writeHead(Number(query.get("status") ?? 302), { location: query.get("to") ?? "/hello" }).end();
          return;
        case "/loop":
          res.writeHead(302, { location: "/loop" }).end();
          return;
        case "/binary":
          res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
          return;
        case "/echo":
          res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, headers: req.headers, body }));
          return;
        default:
          res.writeHead(404).end("nope");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    hits: (path) => counts.get(path) ?? 0,
    seen,
    closed,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Rig {
  readonly state: StateWriter;
  readonly net: Net;
  readonly db: Db;
  readonly dispatch: Dispatch;
  readonly clock: { now: number };
}

export async function rig(policy: NetPolicy, opts: { readonly fetch?: typeof globalThis.fetch } = {}): Promise<Rig> {
  const clock = { now: 1_000_000 };
  const now = (): number => clock.now;
  const state = createState({ now });
  new TestMachine(state);
  const db = await createMemoryDb({ now });
  let dispatch: Dispatch | null = null;
  const net = createNet({ state, dispatch: (env) => dispatch!(env), kv: db, now, policy, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  const none = (): null => null;
  const handlers: OpHandlers = {
    exec: none,
    "cron.register": none,
    "cron.run": none,
    "store.set": none,
    "store.delete": none,
    "store.clear": none,
    control: none,
    "net.fetch": net.handle,
  };
  dispatch = createDispatch(state, "machine:main", handlers);
  return { state, net, db, dispatch, clock };
}

/** Poll until `check` is true, at most `ms`. */
export async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await sleep(5);
  }
}
