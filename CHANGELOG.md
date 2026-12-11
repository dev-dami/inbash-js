# Changelog

All notable changes to this repository are listed here. Per-package changelogs: [`inbash`](packages/inbash/CHANGELOG.md), [`@inbash/react`](packages/react/CHANGELOG.md). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the packages follow [Semantic Versioning](https://semver.org/); before 1.0, minor versions may change the API.

## [0.1.0] - Unreleased

First release of `inbash` and `@inbash/react`.

### Added

- `inbash`: exec, cron, store and net primitives on one `Runtime`, all built on one controller contract (the same verbs, snapshot and lifecycle for every running thing, and one ordered event stream).
- `runtime.fs`: file access to the guest.
- Kernel adapters behind a capabilities-as-data interface, a v86 adapter, and a conformance kit (`inbash/testing`) for new adapters.
- Trust levels and grants: agent runs are unprivileged and reach the store and network only through per-run grants; `trust: "app"` for setup that needs root.
- Bridge v2: the host-guest RPC channel, with per-run rate limits.
- Snapshots: save and restore of the machine to skip cold boot.
- Durable cron with catch-up, a report outbox for runs, and `inbash/server`, a reference receiver for reported runs.
- `@inbash/react`: `InbashProvider`, `useBoot`, `useRuntime`, `useController`, `useVerbs`, `useEvents`, `useStoreKey`, `ControllerVerbs`, `EventLog`, `ProcessOutput`.
- `@inbash/image`: the default Alpine image (kernel, initrd, BIOS, manifest) as an npm package; `inbash` fetches `https://cdn.jsdelivr.net/npm/@inbash/image@<version>/manifest.json` when no `image` option is given.
- Package metadata, `publishConfig`, and a published manifest without the workspace-only `inbash-source` export condition.

### Known limits

- Multi-tab leader election is not implemented; one tab per storage scope ([#2](https://github.com/dev-dami/inbash-js/issues/2)).
- Guest NIC modes (fetch/wisp) bypass grants for agent runs ([#3](https://github.com/dev-dami/inbash-js/issues/3)).
- Agent uid pool: 32 uids by default (`INBASH_UID_POOL` build arg); extra agent runs queue FIFO and fail `pool_exhausted` after `queueTimeoutMs`. A quarantined uid returns only when its processes are gone, re-swept when the pool runs dry ([#4](https://github.com/dev-dami/inbash-js/issues/4)).
- v86 has no raw bulk channel; `V86_CAPS.bulk` is false ([#5](https://github.com/dev-dami/inbash-js/issues/5)).
- The guest `inbash` CLI has no bounded lock wait ([#6](https://github.com/dev-dami/inbash-js/issues/6)).
- The default image ships as `@inbash/image` on npm (served via jsDelivr; GitHub release assets are a mirror). Verify browser CORS on first release ([#7](https://github.com/dev-dami/inbash-js/issues/7)). No golden snapshot yet.
- Benchmarks are not yet reproducible on reference hardware ([#8](https://github.com/dev-dami/inbash-js/issues/8)).
- fs watch limits, agent default cwd and docs nits ([#10](https://github.com/dev-dami/inbash-js/issues/10)).

[0.1.0]: https://github.com/dev-dami/inbash-js/releases/tag/v0.1.0
