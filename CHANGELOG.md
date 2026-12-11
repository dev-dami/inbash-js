# Changelog

All notable changes to this repository are listed here. Per-package changelogs: [`@dev-dami/inbash`](packages/inbash/CHANGELOG.md), [`@dev-dami/inbash-react`](packages/react/CHANGELOG.md). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the packages follow [Semantic Versioning](https://semver.org/); before 1.0, minor versions may change the API.

## [0.1.0] - 2026-12-11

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
- Agent uid pool: `INBASH_UID_POOL` image build arg (default 32); extra agent runs wait in a FIFO queue (`queueTimeoutMs`, `pool_exhausted`); quarantined uids are re-swept when the pool runs dry; `machine.inspect().detail.pool`.
- The guest `inbash` CLI waits at most `INBASH_LOCK_TIMEOUT` seconds (default 30) for its run's lock, then exits 2.
- A raw bulk channel on v86 (virtio-console port 2); `V86_CAPS.bulk` is true and the conformance bulk group passes.
- `runtime.fs.watch(path, { recursive: true })` (up to 256 directories), an `unknown` event for names the watcher cannot parse, and `watch().ready`. Agent runs start in their private `$TMPDIR`.
- Snapshot restore budget of 20 s (`restoreTimeoutMs`); a timed-out restore falls back to the next snapshot without deleting it; `restoreFallback` and `restoreRetried` on the machine detail.
- `scripts/bench.mjs` and a bench workflow on `ubuntu-24.04`; results are attached to each release.

### Known limits

- Nothing runs after the tab closes; schedules that must fire need a server fallback (`cron.export()`).
- Installing from GitHub Packages needs a token with `read:packages`, even for public packages.
- The default image is served from GitHub Pages, which needs the repository to be public; until then pass `image: { url }`. No golden snapshot is published yet.
- Same-origin pages can disturb `tabs: "leader"` followers by posting on the scope's BroadcastChannel; they cannot raise a call's trust.
- Root inside the guest (`trust: "app"`) can remove the network isolation rules; agent runs cannot.
- The bulk channel's guest end is a sink until something reads it; guest-to-host bulk data is unused.
- Benchmark numbers in the docs come from one loaded dev host until the first bench workflow run on reference hardware.

[0.1.0]: https://github.com/dev-dami/inbash-js/releases/tag/v0.1.0
