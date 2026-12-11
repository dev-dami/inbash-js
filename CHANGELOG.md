# Changelog

All notable changes to this repository are listed here. Per-package changelogs: [`@dev-dami/inbash`](packages/inbash/CHANGELOG.md), [`@dev-dami/inbash-react`](packages/react/CHANGELOG.md). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the packages follow [Semantic Versioning](https://semver.org/); before 1.0, minor versions may change the API.

## [0.1.0] - Unreleased

First release of `@dev-dami/inbash` and `@dev-dami/inbash-react`.

### Added

- `@dev-dami/inbash`: exec, cron, store and net primitives on one `Runtime`, all built on one controller contract (the same verbs, snapshot and lifecycle for every running thing, and one ordered event stream).
- `runtime.fs`: file access to the guest.
- Kernel adapters behind a capabilities-as-data interface, a v86 adapter, and a conformance kit (`@dev-dami/inbash/testing`) for new adapters.
- Trust levels and grants: agent runs are unprivileged and reach the store and network only through per-run grants; `trust: "app"` for setup that needs root.
- `tabs: "leader"`: tabs of one scope share a machine through a Web Lock leader; followers relay calls, in-flight calls are re-sent to a new leader, and a relayed call times out with `leader-lost` after 30 s.
- Bridge v2: the host-guest RPC channel, with per-run rate limits.
- Guest NIC modes (`fetch`/`wisp`) no longer bypass grants for agent runs: the guest kernel rejects non-loopback egress of every pool uid (netfilter owner match); agent runs fail with "network isolation unavailable" if the rules cannot be installed.
- Snapshots: save and restore of the machine to skip cold boot.
- Durable cron with catch-up, a report outbox for runs, and `@dev-dami/inbash/server`, a reference receiver for reported runs.
- `@dev-dami/inbash-react`: `InbashProvider`, `useBoot`, `useRuntime`, `useController`, `useVerbs`, `useEvents`, `useStoreKey`, `ControllerVerbs`, `EventLog`, `ProcessOutput`.
- The default Alpine image (kernel, initrd, BIOS, manifest) is deployed to GitHub Pages under `image/v<version>/` and mirrored as GitHub release assets; `@dev-dami/inbash` fetches `https://dev-dami.github.io/inbash-js/image/v<version>/manifest.json` when no `image` option is given.
- Packages are published to GitHub Packages as `@dev-dami/inbash` and `@dev-dami/inbash-react` (GitHub's npm registry only accepts packages scoped to the repository owner). Installing needs a token with `read:packages`.
- Package metadata, `publishConfig`, and a published manifest without the workspace-only `inbash-source` export condition.

### Known limits

- Multi-tab leader election is not implemented; one tab per storage scope ([#2](https://github.com/dev-dami/inbash-js/issues/2)).
- Guest NIC modes (fetch/wisp) bypass grants for agent runs ([#3](https://github.com/dev-dami/inbash-js/issues/3)).
- Agent uid pool: 32 uids by default (`INBASH_UID_POOL` build arg); extra agent runs queue FIFO and fail `pool_exhausted` after `queueTimeoutMs`. A quarantined uid returns only when its processes are gone, re-swept when the pool runs dry ([#4](https://github.com/dev-dami/inbash-js/issues/4)).
- The guest `inbash` CLI has no bounded lock wait ([#6](https://github.com/dev-dami/inbash-js/issues/6)).
- The default image is served from GitHub Pages, which needs the repository to be public. No golden snapshot yet.
- Benchmarks are not yet reproducible on reference hardware ([#8](https://github.com/dev-dami/inbash-js/issues/8)).
- fs watch limits, agent default cwd and docs nits ([#10](https://github.com/dev-dami/inbash-js/issues/10)).

[0.1.0]: https://github.com/dev-dami/inbash-js/releases/tag/v0.1.0
