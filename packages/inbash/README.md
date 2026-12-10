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

## License

MIT
