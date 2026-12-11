# Inbash

Inbash is a local-first compute runtime for web applications that run agents. It boots an emulated Alpine Linux machine (v86, i386) in a browser tab or in Node, and exposes four primitives on one `Runtime`: `exec` (real Linux processes), `cron` (durable schedules), `store` (a SQLite key-value store) and `net` (an allowlisted fetch gateway). Each running thing is a controller with the same contract, and every change is one line in one ordered event stream. Agent code runs as an unprivileged user and reaches the host only through grants you pass per run.

## Packages

| package | what | version |
|---|---|---|
| [`@dev-dami/inbash`](packages/inbash) | the runtime, command helpers, a reference cron-report server, test helpers | 0.1.0 |
| [`@dev-dami/inbash-react`](packages/react) | hooks and headless components over a runtime | 0.1.0 |

## Install

GitHub Packages hosts these packages, and it asks for a token even to install a public package. Create a personal access token (classic) with `read:packages`, export it as `GITHUB_TOKEN`, and add a `.npmrc` next to your `package.json`:

```ini
@dev-dami:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then:

```sh
pnpm add @dev-dami/inbash
pnpm add @dev-dami/inbash-react react   # optional
```

ESM only. Node 22 or later, or a modern browser with a bundler.

## Quick start

```ts
import { Inbash, sh, v86Driver } from "@dev-dami/inbash";

// Node. In a browser pass image: { url } and v86Driver({ wasmUrl }) instead.
const runtime = await Inbash.boot({ storage: "memory", image: { dir: "images/alpine/dist" }, kernel: v86Driver() });

// an agent run: unprivileged, and it reaches nothing unless granted
const route = "LOS-LHR";
runtime.net.setPolicy({ allow: ["self"], guest: ["api.example.com"] });
await runtime.exec(sh`inbash fetch https://api.example.com/fares/${route} > $TMPDIR/r.json && inbash store set flights ${route} < $TMPDIR/r.json`, {
  grants: { store: ["flights"], net: ["https://api.example.com"] },
});

// your own setup code runs as root with trust: "app"
await runtime.exec("apk add curl jq sqlite", { trust: "app" });

console.log(await runtime.store("flights").get(route));
await runtime.shutdown();
```

The image is not bundled. Build it with `images/alpine/build.sh` or serve your own; see the [getting started guide](docs/content/docs/index.mdx) for the browser setup (image URL, v86 wasm, workers).

## Docs

The pages live in [`docs/content/docs`](docs/content/docs):
[getting started](docs/content/docs/index.mdx), [exec](docs/content/docs/exec.mdx), [cron](docs/content/docs/cron.mdx), [store](docs/content/docs/store.mdx), [net](docs/content/docs/net.mdx), [security](docs/content/docs/security.mdx), [fs](docs/content/docs/fs.mdx), [controllers](docs/content/docs/controllers.mdx), [kernels](docs/content/docs/kernels.mdx), [durable cron](docs/content/docs/durable-cron.mdx), [browser limits](docs/content/docs/browser-limits.mdx). [ARCHITECTURE.md](ARCHITECTURE.md) has the design.

## Limits

- Closing the tab stops the machine. Cron fires only while a tab is open; missed fires can catch up on the next visit.
- One tab per storage scope today ([#2](https://github.com/dev-dami/inbash-js/issues/2)).
- The guest is emulated i386 and slow. Cold boot in Node is 8-11 s; snapshot restore is about 1.5 s.
- Guest network card modes can bypass grants for agent runs ([#3](https://github.com/dev-dami/inbash-js/issues/3)); the default has no NIC.
- The default image is served from GitHub Pages (`https://dev-dami.github.io/inbash-js/image/v<version>/manifest.json`, with CORS), which works once the repository is public; self-host with `image: { url }` until then. There is no golden snapshot yet; benchmarks are not yet reproducible on reference hardware ([#8](https://github.com/dev-dami/inbash-js/issues/8)).

The full list is in the [changelog](CHANGELOG.md).

## License

MIT, see [LICENSE](LICENSE). `inbash` bundles v86 (BSD-2-Clause) and `@sqlite.org/sqlite-wasm` (Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
