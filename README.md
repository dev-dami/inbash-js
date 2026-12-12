# Inbash

[![CI](https://github.com/dev-dami/inbash-js/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dev-dami/inbash-js/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/dev-dami/inbash-js)](https://github.com/dev-dami/inbash-js/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Run Linux commands in a browser tab or Node.js.** Inbash boots Alpine Linux with v86 and gives your JavaScript app a shell, a SQLite store, a scheduler and a network gateway.

Give an agent a workspace on the user's device. Let it run a script, save the result and refresh it on a schedule. Your app chooses which stores and hosts each run can access and follows the work through one ordered event stream.

[Browser setup](docs/content/docs/index.mdx#boot-in-the-browser) · [React hooks](docs/content/docs/index.mdx#react) · [Flight tracker example](examples/flyaux) · [Contributing](CONTRIBUTING.md)

## Run a command and read its result

Here the guest writes its kernel name to SQLite. JavaScript reads it back through the same runtime.

```js
import { Inbash } from "@dev-dami/inbash";

const runtime = await Inbash.boot({ image: { dir: "images/alpine/dist" } });
try {
  await runtime.exec("uname -s | inbash store set demo kernel", {
    grants: { store: ["demo"] },
  });
  console.log(await runtime.store("demo").get("kernel"));
} finally {
  await runtime.shutdown();
}
```

### Try it from source

With Node 24, pnpm and the GitHub CLI, run the [example](packages/inbash/examples/quickstart.mjs) from a fresh checkout. The release includes the kernel, initrd, BIOS files and manifest.

```sh
git clone https://github.com/dev-dami/inbash-js.git
cd inbash-js
pnpm install --frozen-lockfile
pnpm --filter @dev-dami/inbash build
gh release download v0.1.0 -D images/alpine/dist -p manifest.json -p vmlinuz -p initrd.gz -p '*.bin' -p SHA256SUMS
(cd images/alpine/dist && sha256sum -c SHA256SUMS)
node packages/inbash/examples/quickstart.mjs
```

The example prints `Linux` and shuts down the machine.

## Build with Inbash

| What you want to do | Where to start |
| --- | --- |
| Stream command output, cancel a process or move files into the guest | [Exec](docs/content/docs/exec.mdx) · [Files](docs/content/docs/fs.mdx) |
| Save JSON in SQLite and watch a key for changes | [Store](docs/content/docs/store.mdx) |
| Schedule jobs and catch up on the next visit | [Cron](docs/content/docs/cron.mdx) · [Durable jobs](docs/content/docs/durable-cron.mdx) |
| Grant a run access to specific hosts and stores | [Network](docs/content/docs/net.mdx) · [Security](docs/content/docs/security.mdx) |
| Share one machine across tabs and track its lifecycle | [Tabs and performance](docs/content/docs/browser-limits.mdx) · [Controllers](docs/content/docs/controllers.mdx) |

## Install in your app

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

Use the [getting started guide](docs/content/docs/index.mdx) to serve the image and WebAssembly files in a browser or select a local image in Node.

[Runtime](packages/inbash) · [React](packages/react) · [Kernel adapters](docs/content/docs/kernels.mdx) · [Architecture](ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

## License

MIT, see [LICENSE](LICENSE). `inbash` bundles v86 (BSD-2-Clause) and `@sqlite.org/sqlite-wasm` (Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
