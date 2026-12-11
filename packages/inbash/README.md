# inbash

Local-first compute runtime for agentic web applications. It boots an emulated Alpine Linux machine (v86) in a browser tab or in Node and gives you four primitives on one `Runtime`: `exec` (real Linux processes), `cron` (durable schedules), `store` (SQLite key-value) and `net` (an allowlisted fetch gateway). Every running thing is a controller with the same verbs and snapshot, every change is one ordered event, and agent runs get only the access you grant them.

## Install

GitHub Packages hosts these packages, and it asks for a token even to install a public package. Create a personal access token (classic) with `read:packages`, export it as `GITHUB_TOKEN`, and add a `.npmrc` next to your `package.json`:

```ini
@dev-dami:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then:

```sh
pnpm add @dev-dami/inbash
```

ESM only. Node 22 or later, or a modern browser bundler.

## Quick start

```ts
import { Inbash, sh, v86Driver } from "@dev-dami/inbash";

// Node. In a browser use image: { url } and v86Driver({ wasmUrl }); see Browser setup.
const runtime = await Inbash.boot({ storage: "memory", image: { dir: "images/alpine/dist" }, kernel: v86Driver() });

// setup code you wrote runs as root
await runtime.exec("apk add curl jq sqlite", { trust: "app" });

// an agent run is unprivileged and reaches only what its grants name
const route = "LOS-LHR";
runtime.net.setPolicy({ allow: ["self"], guest: ["api.example.com"] });
await runtime.exec(sh`inbash fetch https://api.example.com/fares/${route} > $TMPDIR/r.json && inbash store set flights ${route} < $TMPDIR/r.json`, {
  grants: { store: ["flights"], net: ["https://api.example.com"] },
});
console.log(await runtime.store("flights").get(route));
await runtime.shutdown();
```

The guest image is not bundled; build it with `images/alpine/build.sh` in the repository or serve your own.

## Entry points

- `inbash`: the runtime (`create`, `boot`, `Inbash`) plus every public type.
- `@dev-dami/inbash/command`: command builders (`sh`, `script`, `argv`, ...) with no runtime dependencies. Import from here to keep v86 and SQLite out of a bundle that only builds commands.
- `@dev-dami/inbash/server`: a reference receiver for cron runs reported by a tab.
- `@dev-dami/inbash/testing`: `createTestGuest()`, a scripted guest for tests.
- `inbash/v86.worker`, `inbash/db.worker`: worker scripts. The runtime starts them itself with `new Worker(new URL("./v86.worker.js", import.meta.url), { type: "module" })`, a form Vite, webpack 5 and Next detect and bundle. They are exported so tools can resolve the files; a bare `import "inbash/v86.worker"` is not the intended use and does nothing useful (the package is `sideEffects: false`).

SQLite (`@sqlite.org/sqlite-wasm`) is loaded with a dynamic `import()` the first time storage opens, so it is never in the main chunk.

## Browser setup

```ts
import { boot, v86Driver } from "@dev-dami/inbash";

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

## Docs

[Getting started](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/index.mdx), [exec](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/exec.mdx), [cron](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/cron.mdx), [store](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/store.mdx), [net](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/net.mdx), [security](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/security.mdx), [kernels](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/kernels.mdx), [browser limits](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/browser-limits.mdx).

## Limits

- Closing the tab stops the machine; cron fires only while a tab is open.
- One tab per storage scope ([#2](https://github.com/dev-dami/inbash-js/issues/2)).
- Guest NIC modes can bypass grants for agent runs ([#3](https://github.com/dev-dami/inbash-js/issues/3)); the agent uid pool is capped at 16 runs ([#4](https://github.com/dev-dami/inbash-js/issues/4)).
- The default image is served from GitHub Pages once the repository is public (self-host with `image: { url }`); no golden snapshot yet; the guest is emulated i386 and slow (Node cold boot 8-11 s).
- See the [changelog](./CHANGELOG.md) for the full list.

## Licenses

inbash is MIT. `dist/` bundles v86 (BSD-2-Clause) and `@sqlite.org/sqlite-wasm` (Apache-2.0); see `THIRD_PARTY_NOTICES.md`.

## License

MIT
