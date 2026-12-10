// Static server for the browser test: bundles the page and the two dist workers
// with the rolldown tsdown ships, then serves them plus v86.wasm, sqlite3.wasm
// and the local image (images/alpine/dist) under /image/.
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "../..");
const dist = join(pkg, "dist");
const imageDir = join(pkg, "../../images/alpine/dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** The slice of rolldown's API used here (rolldown is tsdown's dependency, not ours). */
interface RolldownLog {
  readonly code?: string;
  readonly message: string;
}
type Rolldown = (options: {
  input: string;
  platform: "browser";
  external?: (RegExp | string)[];
  onLog: (level: string, log: RolldownLog) => void;
}) => Promise<{
  write(options: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}>;

const PAGE =`<!doctype html><meta charset="utf-8"><title>inbash browser test</title><script type="module" src="/page.js"></script>`;

/**
 * The page bundle lands at /page.js, so the runtime's
 * `new URL("./v86.worker.js", import.meta.url)` points at /v86.worker.js
 * (rolldown leaves that expression alone); the workers are bundled separately
 * to exactly those names.
 */
async function bundle(out: string): Promise<void> {
  if (!existsSync(join(dist, "index.js"))) throw new Error("browser test: packages/inbash/dist is missing; run `pnpm build` first");
  const fromPkg = createRequire(join(pkg, "package.json"));
  const fromTsdown = createRequire(fromPkg.resolve("tsdown/package.json"));
  const { rolldown } = (await import(pathToFileURL(fromTsdown.resolve("rolldown")).href)) as { rolldown: Rolldown };
  const entries: Record<string, string> = {
    page: join(here, "page.ts"),
    "v86.worker": join(dist, "v86.worker.js"),
    "db.worker": join(dist, "db.worker.js"),
  };
  for (const [name, input] of Object.entries(entries)) {
    const build = await rolldown({
      input,
      platform: "browser",
      // Only the v86 worker needs these: libv86.mjs's guarded Node probes, never run in a
      // browser (see src/kernel/v86.worker.ts). The page bundle must resolve without them.
      ...(name === "v86.worker" ? { external: [/^node:/, "crypto", "fs", "perf_hooks"] } : {}),
      onLog: (level, log) => {
        if (level !== "warn") return;
        throw new Error(`browser test bundle ${name}: [${level}] ${log.code ?? ""} ${log.message}`);
      },
    });
    await build.write({ dir: out, format: "esm", entryFileNames: `${name}.js`, chunkFileNames: `${name}-[hash].js`, codeSplitting: false });
    await build.close();
  }
}

export interface TestServer {
  readonly url: string;
  /** Request counts by path. */
  readonly hits: Map<string, number>;
  readonly close: () => Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  const out = await mkdtemp(join(tmpdir(), "inbash-browser-"));
  await bundle(out);
  const fromPkg = createRequire(join(pkg, "package.json"));
  const routes: Record<string, string> = {
    "/v86.wasm": fromPkg.resolve("v86/build/v86.wasm"),
    "/sqlite3.wasm": fromPkg.resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm"),
  };
  const hits = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const send = async (file: string): Promise<void> => {
      try {
        const s = await stat(file);
        if (!s.isFile()) throw new Error("not a file");
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": s.size, "cache-control": "no-store" });
        createReadStream(file).pipe(res);
      } catch {
        res.writeHead(404).end();
      }
    };
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "content-type": TYPES[".html"] }).end(PAGE);
    } else if (path === "/favicon.ico") {
      res.writeHead(204).end();
    } else if (routes[path] !== undefined) {
      void send(routes[path]);
    } else if (path.startsWith("/image/")) {
      void send(join(imageDir, normalize(path.slice("/image/".length)).replace(/^(\.\.[/\\])+/, "")));
    } else {
      void send(join(out, normalize(path).replace(/^(\.\.[/\\])+/, "")));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
