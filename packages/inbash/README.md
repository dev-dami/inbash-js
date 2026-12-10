# inbash

Local-first compute runtime for agentic web applications: real Linux processes, durable cron, a persistent store and a policy gateway, inside the browser.

Status: pre-release. The API may change.

## Install

```sh
npm install inbash
```

ESM only. Node 22 or later, or a modern browser bundler.

## Entry points

- `inbash`: the runtime (`create`, `boot`, `Inbash`) plus every public type.
- `inbash/command`: command builders (`sh`, `script`, `argv`, ...) with no runtime dependencies. Import from here to keep v86 and SQLite out of a bundle that only builds commands.
- `inbash/testing`: `createTestGuest()`, a scripted guest for tests.
- `inbash/v86.worker`, `inbash/db.worker`: worker scripts. The runtime starts them itself with `new Worker(new URL("./v86.worker.js", import.meta.url), { type: "module" })`, a form Vite, webpack 5 and Next detect and bundle. They are exported so tools can resolve the files; a bare `import "inbash/v86.worker"` is not the intended use and does nothing useful (the package is `sideEffects: false`).

SQLite (`@sqlite.org/sqlite-wasm`) is loaded with a dynamic `import()` the first time storage opens, so it is never in the main chunk.

## Browser setup

```ts
import { boot, v86Driver } from "inbash";

const runtime = await boot({
  kernel: v86Driver({ wasmUrl: "/assets/v86.wasm" }),
  image: { url: "/image/manifest.json" },
});
```

- **v86 wasm.** Serve v86's `build/v86.wasm` (from the `v86` package) as a static file and pass its URL as `v86Driver({ wasmUrl })`. It is required in browsers; relative URLs resolve against the page.
- **Image.** The guest image is never bundled. Serve the files `images/alpine/build.sh` produces and point `image: { url }` at its `manifest.json` (an optional `integrity` is checked). Fetched images are cached in OPFS.
- **SQLite.** In browsers SQLite runs in a worker (`db.worker.js`). It loads `sqlite3.wasm` from next to that file, which Vite, webpack and Turbopack emit as an asset. If you serve it elsewhere, pass `sqliteWasmUrl`.
- **Workers.** The runtime starts `v86.worker.js` and `db.worker.js` with `new Worker(new URL("./<file>", import.meta.url), { type: "module" })`, so bundlers that understand that form copy them for you. Without a bundler, serve `dist/` as-is.
- **Storage.** `storage: "persistent"` (default) keeps SQLite and session snapshots in OPFS; `storage: "memory"` keeps nothing past the tab and creates no OPFS scope directory.

## Licenses

inbash is MIT. `dist/` bundles v86 (BSD-2-Clause) and `@sqlite.org/sqlite-wasm` (Apache-2.0); see `THIRD_PARTY_NOTICES.md`.

## License

MIT
