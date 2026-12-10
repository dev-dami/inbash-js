# Inbash architecture

Inbash is a backend that runs inside the user's browser tab: a real i386 Linux (v86), a durable cron, a SQLite store and a network gateway with policy. It has four primitives (`exec`, `cron`, `store`, `net`), one controller contract, one runtime state, one ordered event stream, and commands and ops as data.

The typed stubs in `packages/inbash/src` and `packages/react/src` are the binding interface. This document explains them. Claims carry labels: [observed] means the P0 spike at agent/spike-v86@29d9f38 measured it, [reported] means it comes from scouting, [assumed] means a card must verify it.

## 1. Layout

```
package.json  pnpm-workspace.yaml  tsconfig.base.json     one pnpm store, TS 7
packages/inbash/          npm "inbash": ESM-only, sideEffects:false, tsdown
  src/core/               command.ts (Command + sh), controller.ts (contract), ops.ts (Op), state.ts, events.ts
  src/kernel/             driver.ts (KernelDriver, v86Driver), guest.ts (agent protocol)
  src/rootfs/             image.ts (manifest, runtime fetch), snapshot.ts (OPFS snapshots)
  src/runtime/            boot.ts process.ts network.ts storage.ts cron.ts  (+ db/ worker, wave 1)
  src/sdk/                inbash.ts (Inbash.boot / Inbash.create)
  src/testing/            TestGuest: a test double, exported as inbash/testing
packages/react/           @inbash/react: hooks over useSyncExternalStore, headless components
images/alpine/            the spike's Dockerfile/build.sh + inbashd agent + inbash CLI; exports dist/, never npm
examples/flyaux/          Next.js 16 App Router
docs/                     Fumadocs site
```

Subpath exports: `inbash` (everything), `inbash/command` (pure, no v86, so servers can audit and replay), `inbash/testing`. Workspace consumers resolve `src` through the `inbash-source` export condition.

## 2. Spine: commands, ops, state, events

- **Command** is what a guest process runs. It has two shapes. `argv` is a program plus its arguments. `script` holds a `template` (text the developer wrote) and `args` (values, always quoted). A plain string such as `exec("apk add curl")` becomes `{kind:"script", template:["apk add curl"], args:[]}`. The tag `` sh`jq ${f}` `` quotes every hole, an array expands to one word per item, and a nested Script splices in already quoted. There is no raw escape. Quoting happens only in `render()`, right before the guest receives `RUN`.
- **Op** is what the runtime is asked to do: `exec`, `cron.register`, `cron.run`, `store.set/delete/clear`, `net.fetch`, `control{verb,target}`. Every public method is sugar for `runtime.dispatch(op)`. Each op is wrapped in an `OpEnvelope {v, id, at, origin, op}`, which is JSON and is logged as `op.dispatched`. That one funnel covers audit, replay, follower tabs (envelopes go over BroadcastChannel), guest calls (`origin: guest:<proc>`) and cron (`cron:<job>`).
- **RuntimeState** is the single registry and the single commit point. `commit(id, patch, events)` assigns a gap-free `seq`, replaces the snapshot and appends the events, all synchronously. As a result, `snapshot.seq >= N` holds after you see event N. The write side (`StateWriter`) is internal.
- **EventStream** is one ordered log: `subscribe({since})` replays retained events and then goes live with no gap and no duplicate. `tail` reads the in-memory ring. `history` reads the SQLite `events` table. The leader assigns `seq`, so every tab sees the same order.

## 3. The controller contract

```ts
type Kind = "machine" | "process" | "job" | "store" | "request";
type Status = "idle" | "running" | "paused" | "succeeded" | "failed" | "cancelled";
interface Controller<K extends Kind> {
  id: `${K}:${string}`; kind: K; caps: Caps<K>;          // caps = Semantics[K], or false = method typed never
  start(reason?): Promise<Snapshot<K>>;                  // idle -> running
  pause(reason?): Promise<Snapshot<K>>;                  // running -> paused
  resume(reason?): Promise<Snapshot<K>>;                 // paused -> running
  cancel(reason?): Promise<Snapshot<K>>;                 // idle|running|paused -> cancelled, cascades to children
  inspect(): Snapshot<K>;                                // sync, stable ref until rev changes
  observe(fn): Unsubscribe;                              // useSyncExternalStore(c.observe, c.inspect)
}
interface Snapshot<K> { id; kind; status; rev; seq; since; parent; label; command; error; detail: DetailOf[K] }
```

| kind | start | pause | resume | cancel |
|---|---|---|---|---|
| machine (boot) | boot | halt-cpu (v86 `stop()`, the whole VM freezes) [observed] | run-cpu | shutdown (flush, destroy) |
| process (exec) | spawn | SIGSTOP to the process group [observed] | SIGCONT | SIGTERM, then SIGKILL after graceMs |
| job (cron) | arm | disarm (a running run continues) | rearm; fires missed while paused count as `skipped`, never caught up | retire (row kept for audit, active run cancelled) |
| store | open | freeze-writes (writes reject `frozen`, reads work) | thaw (nothing was queued) | close handle (data stays) |
| request (net) | dispatch | hold (if queued, not sent; if streaming, stop pulling the body) | release | abort |

Rules: verbs resolve once the transition is committed, not when the work finishes. A verb that is illegal in the current status rejects with `invalid-transition`. Cancel cascades to children; pause never cascades. `TRANSITIONS` is a data table shared by the implementation, the tests and the UI.

## 4. Kernel seam (built on the spike's numbers)

These facts come from the spike [observed]. The rootfs lives entirely in the initramfs (11 MB, builds in about 12 s, no 9p). Cold boot takes 8-11 s at 128 MB. `save_state` produces 56 MB and restore takes 330 ms. Guest memory must exceed 64 MB plus the initrd size. A serial round trip has a median of 10 ms. Over the tty, stderr comes back merged with stdout. The relay `fetch` network works after `modprobe virtio_net` and a static IP; DHCP fails.

- **Layers:** controllers -> `Guest` (agent protocol) -> `KernelDriver` (serial0, bulk hvc0, halt/run, saveState) -> v86. In the browser, v86 runs in a dedicated Worker; in Node it runs in-process.
- **Agent:** `inbashd` is a BusyBox sh script that inittab starts on ttyS0, replacing the spike's getty autologin. It sets `stty raw -echo` on ttyS0 and hvc0. The protocol is in `kernel/guest.ts`. Host-to-guest lines are `RUN id <b64 script> [<b64 stdin>]`, `SIG`, `PUT`, `RES`, `PING nonce epoch` and `REAP`. Guest-to-host lines start with `\x1eINB1 ` and are `READY`, `PONG`, `PID`, `ACK id`, `EXIT id code`, `RPC n <b64>` (legacy; the CLI sends RPCs on the bulk channel, see Guest to host) and `ERR`. Host-to-guest also has `RESC` (chunked replies). Exactly one process writes to serial (the agent's emitter loop). Every other producer writes to a FIFO in lines shorter than PIPE_BUF, so each write is atomic. Process output (`OUT`) does not use serial; it goes over the bulk channel below. `SIG` and `REAP` use `kill -SIG -PGID`: BusyBox `kill` rejects `--`.
- **Bulk channel (hvc0):** each process runs as `setsid sh cmd.sh <in >out 2>err` under `/tmp/inbash/p/<id>/`, so stdout and stderr never merge. A per-process watcher polls every 50 ms and sends new bytes over virtio-console port 0 (guest `/dev/hvc0`, `stty raw -echo`, held open on fd 5 because hvc resets termios on last close). Serial keeps only control frames. A bulk frame is a header line `\x1eINB1 OUT <id> <1|2> <offset> <len>\n` followed by exactly `<len>` raw bytes, no base64. Writers hold `flock` on `/tmp/inbash/bulk.lock`, so a header and its payload stay contiguous. The payload is written with `dd bs=65536`, because hvc0 cost is per write(2). The watcher writes its final flush before it emits `EXIT`, and the driver delivers serial and bulk bytes through one arrival-ordered host queue (`onBulk`), so a process's output always precedes its `EXIT`. Order between stdout and stderr is accurate only to the chunk. A frame carries at most 1 MiB (the watcher splits larger flushes). `REAP` takes the bulk lock before it kills watchers, so no frame is cut mid-payload. As a backstop, the host resets its bulk parser on `ACK reap` and on every handshake, and it drops a header that is malformed or longer than 1 MiB and scans for the next header line. On `ACK reap`, every process still pending on the host settles as `{exitCode: null, signal: "KILL", reason: "reaped"}`.

  Measurements [observed, v86 0.5.494, K1]:

  | Path | Result |
  |---|---|
  | Old sh `read` loop, base64 lines over serial | 64 KiB in 16.3 s |
  | Raw serial | ~181 KiB/s on the wire |
  | hvc0, `dd` 64 KiB writes, guest side | 1 MiB in 0.79-0.86 s |
  | End to end, 1 MiB stdout (kernel test) | 4.6-5.3 s, of which 2-3 s is the test's `tr` producer |
- **Trust boundary:** the guest is untrusted. Any guest process can open `/tmp/inbash/out.fifo` or `/dev/hvc0` and forge frames: `RPC` with any `from`, `EXIT`, `PID`, `ACK` or `OUT` for another process id, or hold `bulk.lock`. The host therefore parses every frame defensively (bulk header and frame lengths bounded, bulk numeric fields checked, frames for unknown ids dropped). RPC authorisation is host-side: each RPC becomes an Op that goes through policy, and `from` is used only to attribute the Op (origin `guest:<id>`), never to grant privileges. A forged frame can at worst garble output or exit status of processes inside the same guest, which code in that guest could do anyway.
- **Guest to host:** the `inbash` CLI in the image (`inbash store get|set|list`, `inbash fetch`) sends `RPC` frames. The host turns each into an Op, so it passes through policy and appears in the event stream. 9p is not used in v1.
  K-RPC: requests and replies may each be up to 8 MiB of JSON (`MAX_RPC_BYTES`), enforced on both sides. A request goes on the bulk channel as `\x1eINB1 RPC <n> <len>\n` plus `<len>` raw JSON bytes, written under `bulk.lock` like `OUT`, so two processes' requests never interleave and the host assembles each frame whole (no per-`n` reassembly). The CLI keeps values in temp files and passes them to jq with `--slurpfile`/`--rawfile`, because one argv string is capped at 128 KiB. It refuses an over-limit value or request itself (`exit 2`, nothing sent). The host answers an over-limit `RPC` header with a `too-large` error and resyncs. The legacy serial form `RPC <n> <b64>` is still accepted. Replies of up to 3000 base64 chars stay one `RES` line. Longer replies go as `RESC <n> <len> <last>\n<len base64 bytes>`, 32 KiB per chunk, one chunk in flight until the agent's `ACK r<n>`, so the guest tty backlog stays bounded. The agent reads each chunk with `dd bs=<len> count=1 iflag=fullblock`, because sh `read` takes one byte per syscall (~4 KiB/s), and renames `rpc/<n>.part` to `<n>.res` on the last chunk. A reply over the limit becomes a `too-large` error on the host (and on the agent too, if it ever gets one). Why bulk for requests and serial for replies: the driver has no host-to-guest bulk path, and hvc0 moves requests at MiB/s where serial base64 lines would manage ~136 KiB/s. Measurements [observed, K-RPC kernel test]: `inbash store set` of 300 KB random data as base64 (405 KB) takes 7.9 s end to end, and a 1 MiB `store get` reply takes 12.1 s (85 KiB/s). A profile shows the guest's jq passes take most of the set time (about 0.5 s to start plus about 2-3 s per pass over 400 KB, four passes); the hvc0 transfer itself takes well under 1 s. Folding these into one jq pass each way is the next speedup.
- **Boot path (snapshots, `rootfs/snapshot.ts`):** try a valid session snapshot first, then the golden snapshot (local, else published in the manifest), then a cold boot (and save a golden snapshot in idle time). Snapshots live in OPFS at `inbash/<scope>/snapshots/{golden-<key>, session-a, session-b}.v86` plus `index.json`, which is written last as an atomic pointer. Invalidation: the key is a sha256 over the driver version, image id, kernel/initrd/BIOS hashes, agent version, memory and network mode. A mismatch, or a restore that fails within 5 s, deletes the blob. Session saves happen 30 s after the last process exits, on `visibilitychange: hidden` (best effort) and on shutdown, always into the inactive slot. A restore never resurrects a process: after `PONG`, the host sends `REAP` and cron marks the affected runs interrupted. `PING` also resets the guest clock.
- **Node CI boots real v86:** the vitest project `kernel` uses `images/alpine/dist` (built by build.sh, cached in `~/.cache/inbash/images`) and runs real commands. `TestGuest` is the only double. It is keyed by the canonical Command, never interprets shell, and is allowed only in controller unit tests.

## 5. Store, cron, multi-tab

- **SQLite:** one dedicated worker runs `@sqlite.org/sqlite-wasm` with the opfs-sahpool VFS (no COOP/COEP needed) [reported]. Node uses the same SQL in memory. Tables: `kv(ns,key,value,expires_at,rev,updated_at)`, `jobs` (the spec columns plus policy columns, see `JobRow`), `runs` (PK job_id, scheduled_for, attempt, which makes fires idempotent), and `events`. Store and cron data never go into a snapshot.
- **Cron:** there is no crond in the guest; the leader's scheduler is the only clock. On reopen, it (1) marks expired-lease runs interrupted and retries them or marks them failed, (2) handles missed fires per `catchUp`: false skips them all, true runs one coalesced fire, `{max}` runs the last N, (3) arms a single timer, which is re-evaluated on visibility and resume. `cron.export()` hands job specs to a server fallback.
- **Multi-tab:** the Web Lock `inbash:<scope>:leader` decides which tab owns the VM, SQLite and cron. sahpool is exclusive per origin anyway. Followers post envelopes over BroadcastChannel and receive the event stream. When the leader dies, the next tab restores a snapshot and recovers. Follower controllers that were in flight fail with `leader-lost`.

## 6. net

There is one host gateway for app code and for guest `inbash fetch` calls. It applies an allowlist policy (default `self`; guest requests need their own list, and auth/cookie headers are stripped), coalesces identical GET requests, caches in store namespace `__net` with a TTL and optional stale-while-revalidate, and makes every request a controller. Guest NIC modes: `gateway` (default, no NIC), `fetch` (relay: HTTP only, static IP 192.168.86.100 [observed], CORS-bound in browsers, optional proxy), and `wisp` (untested). CORS truth: the gateway is page JavaScript and cannot bypass CORS. Provider credentials stay on Flyaux's server, so the gateway calls Flyaux routes.

## 7. Honest limits

- Nothing runs after the tab closes. Hidden tabs are throttled, so a late fire is still a normal fire. Periodic Background Sync is Chrome-only, for installed apps, and gated on engagement; at most it can refresh `net` cache entries from a service worker, never run guest commands. A guaranteed schedule needs the server fallback (`cron.export()`).
- Cold boot takes 8-11 s; restore takes about 330 ms but needs a 56 MB snapshot per slot, so expect about 170 MB of OPFS with golden plus A/B. Node RSS is about 0.5 GB [observed].
- Guest filesystem changes persist only up to the last session snapshot. The loss window is up to about 30 s, or a save on hide that may not finish.
- OPFS can be evicted: Chrome LRU evicts whole origins, Safari's 7-day rule likely applies, Firefox best-effort storage is limited [reported]. Call `runtime.persist()`. An eviction triggers a cold boot plus an empty store, surfaced as the `evicted` code.
- The guest is a slow i386 machine: node in the guest is heavy, so jq and sqlite are baked into the image. There are no raw or server sockets and DHCP does not work.

## 8. Rejected alternatives

CheerpX/WebVM (proprietary, no redistribution). WebContainers (commercial licence for for-profit use; not Linux). wasmer-js (Modified MIT with an attribution clause above 1M MAU; not a kernel). container2wasm (huge images, slow). BusyBox-wasm (GPL, no kernel). zx as a dependency (Apache-2.0, heavy; we only take its quote-per-item idea). The opfs VFS (needs COOP/COEP; sahpool does not). 9p in v1 (untested; serial is proven). A guest crond (it would die with the snapshot and has no durable state). SharedWorker keep-alive (no Chrome Android support; sahpool requires a dedicated worker). Thenable-free `exec` (the spec's `await runtime.exec(...)` needs a thenable).

## 9. Card plan

Disk is tight (about 4.6 GB free). Share the pnpm store (`--prefer-offline`), write image builds to `~/.cache/inbash/images` once, run `docker builder prune -f` after building, and never commit `dist/`.

**Wave 1 (parallel; `touches` sets are disjoint)**

| id | goal | touches | Accept | needs |
|---|---|---|---|---|
| K1 kernel | v86Driver + agentGuest + inbashd/inbash CLI, image from spike | images/alpine/**, src/kernel/** (not types), test/kernel/** | `pnpm vitest --project kernel`: real v86 runs `echo hi` (stdout "hi", exit 0), `exit 3` (code 3), stdout/stderr separate, SIGSTOP/CONT visible in /proc, RPC round trip, golden save + restore + REAP; BIOS pinned by sha; reports OUT throughput | Docker, v86 0.5.494 |
| K2 spine | command/sh/render, createState, events, op dispatch, ControllerMachine, TestGuest | src/core/**, src/testing/** | vitest: rendered `sh` output run through host `/bin/sh -c` round-trips 1k fuzzed args; seq is gap-free; `subscribe({since})` has no gap or duplicate; TRANSITIONS enforced | none |
| K3 db | SQLite worker, schema, kv TTL, jobs/runs/events, Node in-memory | src/runtime/db/** | vitest (Node, in-memory): TTL is invisible at expiry, CAS on rev, runs PK rejects a double fire, migrations are idempotent | sqlite-wasm |
| K4 react | hooks + headless components over the RuntimeState interface | packages/react/** | vitest + testing-library with a named `FakeRuntimeState` double: render counts drop only on rev change; SSR snapshot constant | react 19, @types/react |

**Wave 2 (controllers wired to the real seams):** P exec (runtime/process.ts on K1+K2), C cron (runtime/cron.ts on K2+K3: recovery and catch-up tests with fake timers), S store + net gateway (storage.ts, network.ts), B boot (boot.ts, rootfs/snapshot.ts, Web Locks/BroadcastChannel, image fetch). Accept for B: reloading a browser tab under Playwright restores the session in under 1 s and recovers an interrupted job.

**Wave 3:** packaging (tsdown, publint, attw, size budget), the styled Inspector skin (a design card with references and a judge), and examples/flyaux (Next 16; jq/sqlite filtering in the guest, `*/5` refresh, gateway to Flyaux routes).

**Wave 4:** docs (Fumadocs): getting started, one page per primitive, the controller contract, the durable cron model, browser limits.

## 10. Open questions

1. Where the default image and golden snapshot are hosted (release assets or a CDN), and whether to publish golden snapshots at all (56 MB; check how well they compress).
2. Can v86's relay `fetch` be routed through our gateway so policy applies to the guest NIC? If not, `fetch` mode bypasses policy and must say so.
3. Does `apk add` of baked packages succeed offline (the spec example)?
4. The BIOS commit to pin for v86 0.5.494.
