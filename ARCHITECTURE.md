# Inbash architecture

Inbash is a backend that runs inside the user's browser tab: a real i386 Linux (v86), a durable cron, a SQLite store and a network gateway with policy. It has four primitives (`exec`, `cron`, `store`, `net`), one controller contract, one runtime state, one ordered event stream, and commands and ops as data.

The typed stubs in `packages/inbash/src` and `packages/react/src` are the binding interface. This document explains them. Claims carry labels: [observed] means the P0 spike at agent/spike-v86@29d9f38 measured it, [reported] means it comes from scouting, [assumed] means a card must verify it.

## 1. Layout

```
package.json  pnpm-workspace.yaml  tsconfig.base.json     one pnpm store, TS 7
packages/inbash/          npm "@dev-dami/inbash": ESM-only, sideEffects:false, tsdown
  src/core/               command.ts (Command + sh), controller.ts (contract), ops.ts (Op), state.ts, events.ts
  src/kernel/             driver.ts (KernelDriver, v86Driver), guest.ts (agent protocol)
  src/rootfs/             image.ts (manifest, runtime fetch), snapshot.ts (OPFS snapshots)
  src/runtime/            boot.ts process.ts network.ts storage.ts cron.ts  (+ db/ worker, wave 1)
  src/sdk/                inbash.ts (Inbash.boot / Inbash.create)
  src/testing/            TestGuest: a test double, exported as @dev-dami/inbash/testing
packages/react/           @dev-dami/inbash-react: hooks over useSyncExternalStore, headless components
images/alpine/            the spike's Dockerfile/build.sh + inbashd agent + inbash CLI; exports dist/, never npm
examples/flyaux/          Next.js 16 App Router
docs/                     Fumadocs site
```

Subpath exports: `@dev-dami/inbash` (everything), `@dev-dami/inbash/command` (pure, no v86, so servers can audit and replay), `@dev-dami/inbash/testing`. Workspace consumers resolve `src` through the `inbash-source` export condition. The condition is for in-repo dev and tests only: the published package ships `dist` and no `src`, and no consumer sets the condition, so it never matches outside the workspace.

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
- **Trust boundary (BUILT today; §11 replaces it after card SEC):** the guest is untrusted. Any guest process can open `/tmp/inbash/out.fifo` or `/dev/hvc0` and forge frames: `RPC` with any `from`, `EXIT`, `PID`, `ACK` or `OUT` for another process id, or hold `bulk.lock`. The host therefore parses every frame defensively (bulk header and frame lengths bounded, bulk numeric fields checked, frames for unknown ids dropped). RPC authorisation is host-side: each RPC becomes an Op that goes through policy, and `from` is used only to attribute the Op (origin `guest:<id>`), never to grant privileges. A forged frame can at worst garble output or exit status of processes inside the same guest, which code in that guest could do anyway.
- **Guest to host:** the `inbash` CLI in the image (`inbash store get|set|list`, `inbash fetch`) sends `RPC` frames. The host turns each into an Op, so it passes through policy and appears in the event stream. 9p is not used in v1.
  K-RPC (v1; v2 frames are in §4b): requests and replies may each be up to 8 MiB of JSON (`MAX_RPC_BYTES`), enforced on both sides. A request goes on the bulk channel as `\x1eINB1 RPC <n> <len>\n` plus `<len>` raw JSON bytes, written under `bulk.lock` like `OUT`, so two processes' requests never interleave and the host assembles each frame whole (no per-`n` reassembly). The CLI keeps values in temp files and passes them to jq with `--slurpfile`/`--rawfile`, because one argv string is capped at 128 KiB. It refuses an over-limit value or request itself (`exit 2`, nothing sent). The host answers an over-limit `RPC` header with a `too-large` error and resyncs. The legacy serial form `RPC <n> <b64>` is still accepted. Replies of up to 3000 base64 chars stay one `RES` line. Longer replies go as `RESC <n> <len> <last>\n<len base64 bytes>`, 32 KiB per chunk, one chunk in flight until the agent's `ACK r<n>`, so the guest tty backlog stays bounded. The agent reads each chunk with `dd bs=<len> count=1 iflag=fullblock`, because sh `read` takes one byte per syscall (~4 KiB/s), and renames `rpc/<n>.part` to `<n>.res` on the last chunk. A reply over the limit becomes a `too-large` error on the host (and on the agent too, if it ever gets one). Why bulk for requests and serial for replies: the driver has no host-to-guest bulk path, and hvc0 moves requests at MiB/s where serial base64 lines would manage ~136 KiB/s. Measurements [observed, K-RPC kernel test]: `inbash store set` of 300 KB random data as base64 (405 KB) takes 7.9 s end to end, and a 1 MiB `store get` reply takes 12.1 s (85 KiB/s). A profile shows the guest's jq passes take most of the set time (about 0.5 s to start plus about 2-3 s per pass over 400 KB, four passes); the hvc0 transfer itself takes well under 1 s. Folding these into one jq pass each way is the next speedup.
- **Boot path (snapshots, `rootfs/snapshot.ts`):** try a valid session snapshot first, then the golden snapshot (local, else published in the manifest), then a cold boot (and save a golden snapshot in idle time). Snapshots live in OPFS at `inbash/<scope>/snapshots/{golden-<key>, session-a, session-b}.v86` plus `index.json`, which is written last as an atomic pointer. Invalidation: the key is a sha256 over the driver version, image id, kernel/initrd/BIOS hashes, agent version, memory and network mode. A key mismatch deletes the blob. The restore handshake budget is 20 s (`BootOptions.restoreTimeoutMs`); a timeout never deletes a blob: the machine skips it and falls back session, then golden, then cold. A restore that throws is retried once on the same blob and only then rejected (that blob alone). `MachineDetail.restoreFallback` is set only when the final outcome is a fallback; a retry that works sets `restoreRetried: true`. A failed save shows in `saveError`. Session saves happen 30 s after the last process exits, on `visibilitychange: hidden` (best effort) and on shutdown, always into the inactive slot. A restore never resurrects a process: after `PONG`, the host sends `REAP` and cron marks the affected runs interrupted. `PING` also resets the guest clock.
- **Node CI boots real v86:** the vitest project `kernel` uses `images/alpine/dist` (built by build.sh, cached in `~/.cache/inbash/images`) and runs real commands. `TestGuest` is the only double. It is keyed by the canonical Command, never interprets shell, and is allowed only in controller unit tests.

### 4a. Kernel adapters (DESIGNED; types BUILT in `kernel/adapter.ts`)

- **`KernelAdapter`** = `{ name, caps, boot, restore, save, halt, run, destroy, onDown, channels? }`. `boot`/`restore` do the agent handshake and return a `GuestSession` (`{ guest, handshake, bulk? }`). The v86 adapter wraps today's `KernelDriver` + `agentGuest`; both stay as its internals.
- **Capabilities are data:** `{ processes, signals, snapshots, posix, users, networking, bulk }`. `V86_CAPS` today has `users: false, bulk: false`; SEC and BR flip them.
- **Degradation:** a verb whose capability is false rejects with code `unsupported`, and the controller exposes it as `caps=false` (e.g. `pause` without `signals`, `trust:"agent"` without `users`, session restore without `snapshots`). Nothing half-works silently.
- **Conformance kit:** one suite per capability (`test/kernel/conformance/*`). A suite runs only when its capability is true. It runs against real v86 in the `kernel` project. `testAdapter(caps)` (a `TestGuest` behind the adapter interface) checks that the runtime degrades correctly for every caps combination.
- **Unikernel / WASI adapter (documented, not shipped):** it would need `boot` -> `GuestSession` whose `guest` implements one-shot `spawn` (argv in, stdout/stderr/exit out) with no inbashd behind it. Likely caps: `processes: false` (no fork, no background jobs), `signals: false` (so `pause`/`kill` degrade), `posix: false` (argv-only commands: no shell, pipes or FIFOs), `users: false` (one identity, so no `trust:"agent"`). `snapshots` only if the engine can serialise linear memory plus host-side state (WASI fds); assume false until shown. `bulk` maps to a host-import byte stream rather than a serial port; `channels` stays empty. Store and fetch RPCs reach the host as host imports, not INB frames, but must arrive as the same `GuestRpcCall` so policy applies unchanged. The conformance kit already runs such an adapter: every false cap skips its suite and `testAdapter(caps)` covers the degradation. We ship no fake unikernel.

## 4b. Guest bridge v2 (BUILT, card BR; probe in `scripts/probe/bridge-v2.ts`)

- **Port (decided): virtio-console port 1 as a plain virtio port, guest `/dev/vport0p1`**, both directions, root 0600. v86 announces ports 1-3 as console ports, so Linux binds port 1 to `/dev/hvc1` and refuses `/dev/vport0p1` (ENXIO). `v86-driver` wraps `virtio_console.SendEvent` and drops the CONSOLE_PORT event for port 1 (`bulkStats().port1Generic`), so the guest sees a generic port. Why not hvc1: hvc input moves 16 bytes per poll pass, so 1 MiB host->guest took 4.66 s on hvc1 against 0.34-0.69 s on vport0p1 [observed]. A generic port admits one opener, so inbashd holds it on fd 8 and is its only reader and writer. Serial keeps control (RUN/SIG/EXIT/PING). Frames are raw: header `INB2 <type> <tag %10s> <len %10s>\n` (32 bytes) + `<len>` bytes, RPCQ guest->host (tag = CLI pid) and RPCR host->guest (`<exit>\n` + body). No base64, no ACK frames. guest.ts keeps the v1 paths for agents that report VERSION 1.
- **Raw bulk channel (issue #5): virtio-console port 2, guest `/dev/vport0p2`.** v86 0.5.494 hard-codes 4 console ports (`this.ports=4` in `libv86.mjs`), so port 2 needs no config change. The driver also drops its CONSOLE_PORT event (generic port, as port 1), relays `onBulk(l, 2)` and `bulkWrite(2, ...)`, and `v86Adapter` exposes them as `session.bulk` with `V86_CAPS.bulk = true`. No framing, no flow control beyond `bulkWrite` back-pressure; inbashd holds the port open with a `cat > /dev/null` sink. RPC on port 1 is untouched.
- **Back-pressure:** inside the driver. `bulkWrite(port, bytes)` sends at most 4 KiB per `virtio-console<p>-input-bytes` while `queues[p===0?0:2p+2].has_request()`, and resumes when the guest notifies the queue: the driver wraps the BAR1 notify `write16` entry (receive queues have an empty notify handler in v86 0.5.494), with a 50 ms guard timer. v86 drops input when no buffer is posted and truncates past its size [observed in libv86 source]. The worker driver forwards `bulk-write` over its message port.
- **Guest hot path (forks cost ~20-80 ms each on v86 under host load):** the CLI writes the request to `$R/<pid>.q`, counting its size with `${#v}` under `LC_ALL=C` (dd's byte count for a stdin value), and puts `<pid> <size>` on `$D/rpcq.fifo`. The inbashd writer sends header + one `dd` of the payload. The inbashd reader reads each header and the RPCR `<exit>` line with the `read` builtin, writes `<exit> <body bytes>` to `$R/<pid>.n`, `dd`s the body (if any) to `$R/<pid>.res` and wakes the CLI with SIGUSR1. The CLI waits with `read -t 1` on a FIFO nobody writes (busybox `read` polls, so the signal ends it), `cat`s a non-empty body, and truncates its files with `:`. The writer prunes files of dead pids every 64 frames. Per RPC: one dd per direction in the agent, plus `cat` (non-empty reply) and `dd` (stdin value) in the CLI. There is no jq, stat, mkfifo, mv or rm on the success path.
- **Asserted on real v86** (`test/kernel/bridge.test.ts`, busybox `time` in the guest after a warm-up RPC; host load 5-12 on 4 cores, so timings swing ~2x):

  | Path | v1 (serial, base64, jq) | BR3 (vport, 11 forks/RPC) | BUILT | Limit |
  |---|---|---|---|---|
  | 1 MiB `inbash store get` | 12.1 s [reported] | 1070 ms | 460-590 ms | < 1 s |
  | 300 KB `inbash store set` (stdin) | 7.9 s [reported] | 740 ms | 320 ms | < 0.7 s |
  | raw 1 MiB host->guest (`bulkWrite`) | | 336-691 ms | 75-489 ms | < 1 s |
  | raw 1 MiB guest->host | | 496-932 ms | 286-383 ms | < 1 s |
  | 1 MiB store get in Chromium (worker driver) | | | 590 ms guest, 1.68 s exec round trip | reported |

  **Limit scheme.** The Limit column is the real target, asserted only by `pnpm perf:bridge` (`packages/inbash/scripts/perf-bridge.mjs`: runs the suite once, prints a table, exits 1 on a miss); run it on an idle machine. The kernel suite, which runs under any load, asserts instead (a) ratios against raw 1 MiB guest->host time T measured warm in the same run, since load slows both: get < 4 T (idle 1.6 T), set < 8 x 0.3 T (idle 3.7); and (b) ceilings ~5x idle: get 2.5 s, set 2 s, raw 3 s, which still fail v1's 12 s get.
  Also asserted: a 16 MiB burst in 8 MiB frames plus a trailing frame both ways (busybox `dd iflag=count_bytes` stops exactly at each frame), two concurrent large RPCs intact, and `bulkStats().hooked && kicks > 0`. The hook can be turned off (`v86Driver({ kickHook: false })` or `INBASH_NO_KICK_HOOK=1`); `bridge-nohook.test.ts` moves 1 MiB byte-exact on the macrotask-poll fallback, and `kick-guard.test.ts` checks on a fake v86 that a hook that never fires costs one 50 ms guard per wait.
- **Wake safety:** the reader signals pid `<tag>` only when `$R/<tag>.q` is non-empty (the CLI empties it as soon as it wakes) and `/proc/<tag>/cmdline` names `/usr/bin/inbash`, so a dead or reused pid gets files, never SIGUSR1. Frame lengths over 8 MiB (+ the `<exit>` line) are refused before `dd`; an RPCR with length 0 writes `- 0` to `.n` (the CLI exits 2, bad reply). The writer's 64-line prune finds dead pids by `.n` or `.q`, so a CLI killed before any reply leaks nothing. Tested in `bridge.test.ts` (kill -9 mid-request, foreign `sleep` pid, empty and oversized RPCR). Not covered: a reply for a dead pid that a new inbash CLI reused while waiting (needs a per-request nonce in the tag). The 1 MiB `fs` read/write target belongs to card FS.
- **Probe facts [observed, v86 0.5.494, kernel 6.12.120-virt, 2026-12-10], before the generic-port fix:** the guest has `/dev/hvc0..7` (229:0-7) and `/dev/vport0p0..3` (249:0-3). Opening `/dev/vport0p1` failed with ENXIO while v86 announced it as a console port.

  Two probe runs, one boot each (run 1 / run 2):

  | 1 MiB random bytes | Result |
  |---|---|
  | serial, today's RESC (base64, 32 KiB chunks, ACK each), host->guest | 12.7 s / 8.1 s (80 / 127 KiB/s), md5 ok |
  | hvc0 raw, host->guest, 4 KiB per posted buffer, 1 ms poll | sent 1.29 / 1.65 s, guest file done 1.54 / 2.23 s, md5 ok |
  | **hvc1 (port 1) raw, host->guest** | sent 0.91 s, guest done 1.34 s (guest dd 990 KB/s), md5 ok, 362 waits |
  | hvc1 framed (header line read with sh `read`, then dd) | sent 1.58 s, guest done 2.27 s, md5 ok |
  | **hvc1 guest->host** (`dd bs=65536`) | all bytes on host in 0.92 s, guest dd 0.26 s |
  | /dev/vport0p1 | ENXIO on open |

  The probe's framed-read cost (~0.6 s) came from hvc input pacing, not from sh `read` [assumed]: on the generic port with notify-paced `bulkWrite`, a 31-byte `read` costs less than one fork.

## 5. Store, cron, multi-tab

- **SQLite:** one dedicated worker runs `@sqlite.org/sqlite-wasm` with the opfs-sahpool VFS (no COOP/COEP needed) [reported]. Node uses the same SQL in memory. Tables: `kv(ns,key,value,expires_at,rev,updated_at)`, `jobs` (the spec columns plus policy columns, see `JobRow`), `runs` (PK job_id, scheduled_for, attempt, which makes fires idempotent), and `events`. Store and cron data never go into a snapshot.
- **Cron:** there is no crond in the guest; the leader's scheduler is the only clock. On reopen, it (1) marks expired-lease runs interrupted and retries them or marks them failed, (2) handles missed fires per `catchUp`: false skips them all, true runs one coalesced fire, `{max}` runs the last N, (3) arms a single timer, which is re-evaluated on visibility and resume. `cron.export()` hands job specs to a server fallback.
- **Multi-tab:** default `tabs: "exclusive"` allows one tab per scope. With `tabs: "leader"` the Web Lock `inbash:<scope>` decides which tab owns the VM, SQLite and cron (sahpool is exclusive per origin anyway). Followers post `OpEnvelope`s (or a named read) over BroadcastChannel `inbash:<scope>` and mirror the leader's event stream under the leader's seqs. The leader keeps the envelope's `trust` and `grants` (every tab is the same origin) and rewrites only `origin` to `tab:<id>`. Each in-flight call is a waiter with a timer (`relayTimeoutMs`, default 30 s, then `leader-lost`). When the leader dies the next tab wins the lock, restores a snapshot, rebases seq above everything it saw and announces. A new leader's `welcome` makes followers re-post pending dispatches with the same envelope id (dedupe makes that safe) and, if its seq is lower, reset their mirrored seq to it. A shutdown during promotion waits for it and stops the new leader. A failed promotion rejoins as a follower and retries. Follower controller handles that were in flight fail with `leader-lost`.

## 6. net

There is one host gateway for app code and for guest `inbash fetch` calls. It applies an allowlist policy (default `self`; guest requests need their own list, and auth/cookie headers are stripped), coalesces identical GET requests, caches in store namespace `__net` with a TTL and optional stale-while-revalidate, and makes every request a controller. Guest NIC modes: `gateway` (default, no NIC), `fetch` (relay: HTTP only, static IP 192.168.86.100 [observed], CORS-bound in browsers, optional proxy), and `wisp` (untested). CORS truth: the gateway is page JavaScript and cannot bypass CORS. Provider credentials stay on Flyaux's server, so the gateway calls Flyaux routes.

## 7. Honest limits

- Nothing runs after the tab closes. Hidden tabs are throttled, so a late fire is still a normal fire. Periodic Background Sync is Chrome-only, for installed apps, and gated on engagement; at most it can refresh `net` cache entries from a service worker, never run guest commands. A guaranteed schedule needs the server fallback (`cron.export()`).
- Cold boot takes 8-11 s; restore takes about 330 ms but needs a 56 MB snapshot per slot, so expect about 170 MB of OPFS with golden plus A/B. Node RSS is about 0.5 GB [observed].
- Guest filesystem changes persist only up to the last session snapshot. The loss window is up to about 30 s, or a save on hide that may not finish.
- OPFS can be evicted: Chrome LRU evicts whole origins, Safari's 7-day rule likely applies, Firefox best-effort storage is limited [reported]. Call `runtime.persist()`. An eviction triggers a cold boot plus an empty store.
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

**Round 2 cards** (decisions in `.bench/notes/a2-decisions.md`; paths under `packages/inbash/` unless rooted)

| id | when | goal | touches | Accept | needs |
|---|---|---|---|---|---|
| RD boot split | now | split boot.ts per §13, no behaviour change | src/runtime/boot.ts, src/runtime/assemble/** | boot.ts < 120 lines; every existing vitest project green; `Runtime` type unchanged (typecheck of packages/react + examples); check:graph OK | c-report (landed) |
| KA adapter + kit | parallel with RD (disjoint files) | v86 adapter behind `KernelAdapter`; conformance kit; `testAdapter(caps)` | src/kernel/adapter.ts, src/kernel/v86-adapter.ts (new), src/testing/test-adapter.ts (new), test/kernel/conformance/**. Wiring into assemble/lifecycle.ts waits for RD to land (one follow-up commit) | kit green on real v86 for every V86_CAPS suite; for each cap set to false in testAdapter, the matching verb rejects `unsupported` and the controller shows caps=false; no change to runtime/ before RD lands | none |
| BR bridge v2 | after RD (driver/guest edits only; can start with KA) | port 1 (`/dev/vport0p1`) INB2 frames, `bulkWrite` back-pressure, CLI without jq | images/alpine/** (inbashd, inbash CLI), src/kernel/{guest,v86-driver,worker-driver,v86.worker,driver}.ts, test/kernel/** | real-v86 numbers asserted in `kernel` project: 1 MiB store get < 1 s, 300 KB store set < 0.7 s, raw 1 MiB host->guest and guest->host on port 1 < 1 s each, md5 equal; 4 KiB-per-buffer rule tested (no drop or truncation under a 16 MiB burst); browser worker path passes the same RPC test under Playwright | RD, KA types |
| SEC isolation | after BR | uid pool, per-run channel dir, relay stamping, trust default `agent`, grants and agent policy (§11) | images/alpine/** (inbashd relay, pool users at build), src/kernel/guest.ts (spawn trust), src/runtime/process.ts + exec/**, src/runtime/cron/** (job trust), src/runtime/assemble/guest-rpc.ts (policy), core/ops.ts (fields enforced), examples and tests that need `{trust:"app"}` | **forged-frame test** on real v86: a process in run A cannot inject an EXIT or RPC that the host attributes to run B, and cannot read B's reply (open of B's dir/FIFO fails, B's reply bytes never reach A); a same-uid forgery inside A affects only A; **agent default policy tests**: guest `control`/`cron.*`/`exec` ops rejected, store outside grants rejected, net outside allowlist ∩ grants rejected, rate limit trips; at run end no process of that uid survives (`ps -o user`); `exec()` without options runs as a pool uid (`id -u` ≠ 0); `{trust:"app"}` runs as root | BR |
| FS runtime.fs | after BR + SEC | `FsApi` (§12) over port 1 | src/runtime/fs.ts, src/runtime/assemble/** (wire), core/events.ts (`fs.write`), images/alpine/** (agent fs verbs), test/kernel/fs.test.ts | real v86: 1 MiB writeFile and readFile < 1 s each, bytes equal; ReadableStream write; `fs.write` event carries path, size and sha256 but no content; rename and rm work; stat null for a missing path; watch reports create/modify/delete (inotifyd is present) | BR, SEC |
| DOC security + fs | after SEC / FS | docs pages | docs/** (security page: trust levels, grants, threat model; fs page) | pages build; every example uses the shipped API (`trust`, `grants`, `runtime.fs`) and runs in the docs typecheck | SEC, FS |

## 10. Open questions

1. Where the default image and golden snapshot are hosted (release assets or a CDN), and whether to publish golden snapshots at all (56 MB; check how well they compress).
2. Can v86's relay `fetch` be routed through our gateway so policy applies to the guest NIC? If not, `fetch` mode bypasses policy and must say so.
3. Does `apk add` of baked packages succeed offline (the spec example)?
4. The BIOS commit to pin for v86 0.5.494.

## 11. Security model (DESIGNED; types BUILT in `core/ops.ts`; card SEC)

Today every guest process runs as root, so §4's trust-boundary note holds: any process can forge frames. This section replaces that note once SEC lands.

- **Trust levels:** `exec` defaults to `trust:"agent"` (an unprivileged pool uid, restricted policy). App code opts in with `{trust:"app"}` (root), for example `exec("apk add curl jq sqlite", {trust:"app"})`. Cron job specs take `trust`/`grants` too, default `agent`. Host-origin Ops (local, tab, replay) are trusted. Guest-origin Ops get the trust of the calling process.
- **Grants:** per process, `exec(cmd, {trust:"agent", grants:{ store:["flights"], net:["https://api.example"] }})`. Store access is limited to the granted namespaces. Net access is the guest allowlist ∩ the grants. Rate limits apply per process. An agent process with no grants can reach nothing.
- **Agent policy defaults:** guest calls may not issue `control`, `cron.*` or `exec` ops. Store and net only as granted. Rate limited. App-trust processes keep today's policy.
- **uid pool:** one uid per agent run, taken from a pool of users created at image build (`adduser -D -H -u 10001..`; size is the `INBASH_UID_POOL` build arg, default 32, recorded as `manifest.uidPool` and in `/etc/inbash-uidpool`; BusyBox `su` needs a passwd entry). The process starts via `su -s /bin/sh <user> -c`. When the run ends, inbashd kills every process of that uid and the uid goes back to the pool. Probe [observed]: `adduser` and `su` work. BusyBox `setpriv` cannot change uid (no `--reuid`). `chpst`, `setuidgid`, `runuser` and `sudo` are absent. `su` costs ~0.2 s per call (10 calls in 2 s, against 0 s for `sh -c`). `ulimit -u` is 627 and `ulimit -n` 1024. `unshare`/`nsenter` exist and the kernel has user/pid/mnt/net namespaces (not used in v2). A pool uid could not write a root 0700 dir's 0600 FIFO, nor `/tmp/inbash/out.fifo` (0644) or `/dev/hvc0` (0600).
- **Relay stamping:** each run gets a channel dir (0700, owned by its uid) with a request FIFO. The root relay in inbashd reads it and stamps the process id on every frame it forwards to the host. Agent processes cannot open serial, hvc0/vport0p1 or the agent FIFOs. Replies go back into the run's own dir only. The host looks trust and grants up in its spawn table by the stamped id. It never takes them from a frame's `from` field.
- **/tmp and /proc (card SEC-a2, BUILT):** an agent run gets `umask 077` and a private `TMPDIR=/tmp/inbash/c/<id>/tmp` (inbN 0700, removed with the channel). `/tmp` stays a shared 1777 tmpfs (a per-run `unshare -m` tmpfs was rejected: it would hide `/tmp/inbash`, the channel dir). After `EXIT`, inbashd deletes every file the run's uid owns on `/`, `/tmp`, `/dev/shm` and `/dev/mqueue` (`nice find -P ... -xdev -user N -delete`: never follows a symlink, stays off `/proc`, `/sys`, `/dev` and other runs' channels; ~1 s cold, off the latency path) before the uid returns to the pool; `REAP` does the same for every taken uid (card SEC-a5). `/proc` is mounted `hidepid=2`: an agent sees only its own uid's pids; root (relay, sweep, wake checks) sees all. Tested in `sec.test.ts` ("SEC-a2") on real v86 with a control that root sees the same files and pid.
- **Pool queueing and re-sweep (card GUEST-A2/A3):** the host holds a FIFO `UidPool` (`runtime/exec/pool.ts`) sized from the manifest; a run past the size waits, emitting `process.queued` / `process.dequeued`, and fails `pool_exhausted` after `queueTimeoutMs` (default 60 s). `machine.inspect().detail.pool` = `{size, free, quarantined}`. When inbashd's `pick()` finds no free uid it re-sweeps each quarantined one (`q <id>`): if its cgroup is now empty it cleans the uid (IPC, files, channel) and reuses it, else the guest answers ERR "no free user (quarantined N)" and the host retries with backoff within the queue deadline. The re-sweep runs `ukill`/`ipcclean` in subshells so `do_run`'s variables survive.
- **Hardening (cards SEC-a3..a5, BUILT, tested in `sec.test.ts` on real v86).** (1) *Relay fd attack closed:* the CLI writes `"<pid> <size>"` + payload in-band into the run's FIFO `$C/<id>/q` (0620 root:inbN); the root relay `dd`s exactly `<size>` bytes from the FIFO it opened itself and never opens `/proc/<pid>/fd/*` (test: an O_PATH fd on `/dev/ttyS0` at fd 7 plus a forged header). (2) *Fork bombs:* each pool uid has a cgroup2 `inbN` with `pids.max 128`, plus `ulimit -u 128 -n 256`; run end uses `cgroup.kill`, then a `/proc` sweep fallback; a uid with survivors is quarantined, never reassigned. (3) *IPC leaks:* SysV shm/msg/sem and POSIX mqueues the uid owns or created are removed at run end and on `REAP`. (4) *Staging/`/tmp` exhaustion:* at most 4 RPCs of a run are in flight (a 5th waits unread in its FIFO; other runs are unaffected); `/tmp` is a tmpfs capped at 25% of guest RAM, `/tmp/inbash` ($D: relay staging, replies of app runs, run output) its own 25% tmpfs, and each agent run's channel `$C/<id>` (its replies, staged values and `TMPDIR`) its own 12m tmpfs, so filling `/tmp` or one's `TMPDIR` starves no other run's RPCs. (5) *World-writable paths:* the image build fails if any world-writable non-sticky file or dir exists on `/ -xdev`; with the `/`-wide uid sweep, nothing an agent writes outside its channel survives the run. *Spawn overhead* [observed, `sec.test.ts` verbose, 5 spawns]: agent 986 ms vs app 556 ms (+431 ms; earlier runs +106..+365 ms, so it is noisy around the < 400 ms target; before SEC-a4 +1578 ms). A warm uid pool was dropped (not worth it at this overhead).
- **Threat model.** *Defended:* an agent process forging EXIT/OUT/RPC for another run; reading another run's replies or files under its 0700 dir; reading another concurrent run's files in `/tmp` (created under umask 077) or its `TMPDIR`; reading files a previous run of the same pool uid left in `/tmp`, `/var/tmp`, `/dev/shm`; listing other runs' pids, cmdlines or environ in `/proc`; issuing control, cron or exec; store or net outside its grants; outliving its run (cgroup.kill, uid sweep, quarantine); fork bombs beyond 128 processes; making root open an fd it holds (relay); SysV/POSIX IPC or files (anywhere on `/`, `/tmp`, `/dev/shm`, `/dev/mqueue`) surviving its run, including a planted symlink being followed; exhausting `/tmp/inbash` or another run's channel space; more than 4 RPCs in flight per run. *Not defended:* an agent that makes its own file world-readable (`chmod`) for a concurrent run to read before run end; name squatting in the shared `/tmp` (run B pre-creating `/tmp/<name>` that run A then cannot write or is tricked into reading; the sticky bit stops deletion only — use `$TMPDIR`); system-wide info in `/proc` that hidepid does not cover (`/proc/meminfo`, `/proc/net/*`, load); filling the shared `/tmp` (25% of RAM; the guest kernel has no `CONFIG_TMPFS_QUOTA`), which starves other runs' writes to `/tmp` itself but not their `TMPDIR` or RPCs; several colluding runs together overcommitting guest RAM (the tmpfs caps sum to more than a 128 MB guest); the staged payloads of up to 4 RPCs per run (≤ 8 MiB each) sharing `/tmp/inbash` while the writer is backlogged; processes with the same uid inside one run (they can interfere with each other); kernel exploits and escapes to root inside the guest; CPU DoS within its 128 processes; anything app-trust code does. v86 itself is the sandbox between the guest and the host page.

## 12. Filesystem API (BUILT; card FS)

`runtime.fs` is a namespace for trusted host code, not a fifth primitive: there are no controllers and no Ops. Methods: `readFile(path[, {encoding:"utf8"}])`, `writeFile(path, string | Uint8Array | ReadableStream, {mode?, mkdirp?})` (atomic: temp file `.inbash-w<tag>` in the target directory, then `mv -T`; resolves `{size, sha256}`), `list`, `stat` (null when missing), `mkdir`, `rm`, `rename`, `watch`. Errors are `FsError` with the guest's code (ENOENT, EISDIR, EEXIST, ENOTDIR, ENOSPC, EINVAL, EIO). Operations run as root. Agent processes see files only through the permissions of their uid [observed: an agent exec cannot `cat` a 0600 root file written via fs; an app exec can].

Wire: host-initiated frames on port 1 (protocol in `kernel/guest.ts`, `GuestFs`): `FSRQ` (verb + argument lines), `FSWD` (raw write bytes, <= 4 MiB per frame), answered by `FSRD` (read chunks), `FSRP` (reply) and `FSEV` (watch events). Content never goes into JSON envelopes. A write sends a `wsync` request every 16 MiB, so a failed append (ENOSPC) aborts early instead of at the end. `list` returns tab-free `|` records; a name containing a newline is sent as a separate `N`-prefixed record with `\\` and `\n` escaped. The host refuses NUL and newline in paths.

`writeFile` hashes the bytes as they stream (a small pure-TS SHA-256 in `runtime/sha256.ts`, because WebCrypto cannot hash a stream) and emits `fs.write {path, size, sha256}`: never the content. `runtime.fs` calls made before the machine is up queue (wrapper in `assemble/fs.ts` around the guest gate) and reject with `machine-down` after shutdown.

**Trust and symlinks (card FS-fix).** All `fs` verbs run as root and are for trusted host code only; `read`, `list` and `watch` therefore see every file, whatever its mode. `readFile` and `list` follow symlinks (a link to a directory lists the target); `stat` and `rm` do not (`stat` reports the link itself, `rm` removes the link). `writeFile` never writes through a link: the temp file is renamed over the target path, so a symlink there is replaced. The temp file is `.inbash-w<tag>.<6 random chars>`, created with `mktemp` (O_EXCL, unguessable), so an agent that plants `/tmp/.inbash-w*` links cannot steer root's writes; `list` and `watch` hide `.inbash-w*` names, and a crash can leave one behind. `rm` refuses `/` and any path resolving to it (`/.`, `/..`, `//`, `/a/..`) on both host and guest (`EINVAL`). Only root can write the host FIFO `$D/rpcq.fifo` (0600), and a run's relay forwards only numeric-tag RPCA frames, so an agent cannot forge `FSRP`/`FSEV`/`FSRD` (tested in `fs-api.test.ts`). Watch events come from `inotifyd` line output, so a file name containing a newline is a known limitation (the second line is reported as a garbled event).

`watch` is NOT recursive: it reports entries directly inside the watched directory (inotifyd). The guest's temp file is hidden; a rename of it onto a new name is reported as `create`, onto a known name as `modify` (the watch seeds its known names from a listing). Follower tabs get no `fs` (it needs the guest on port 1).

Measured on real v86 (128 MiB guest, Node) [observed]: 1 MiB `writeFile` 229 ms and `readFile` 184 ms, against 635 ms for one raw 1 MiB guest-to-host port-1 frame measured in the same run (the raw figure includes the guest writing the frame); 5 MiB ReadableStream write 2.1 s. First cold run: 419 ms and 310 ms. These are dev-host numbers; reference numbers come from the bench workflow on `ubuntu-24.04` (`scripts/bench.mjs`) and replace them after its first run.

## 13. Runtime composition (DESIGNED; card RD)

`runtime/boot.ts` (~390 lines today) becomes a short assembler, under 120 lines, over `runtime/assemble/`. Dependency edges are [assumed] until RD reads boot.ts:

| module | owns | depends on |
|---|---|---|
| db.ts | opening the SQLite worker or Node in-memory db, migrations | none |
| events.ts | event log, `subscribe({since})`, outbox | db |
| image.ts | image resolve and fetch (`image-node.ts` in Node) | none |
| snapshots.ts | golden/session slots, key, invalidation | image, kernel adapter |
| dispatch.ts | `createDispatch`, policy hook, controller registry | events, db |
| guest-rpc.ts | GuestRpcCall -> Op, trust/grants lookup (SEC), policy | dispatch |
| lifecycle.ts | boot path (snapshot -> golden -> cold), REAP, halt/run, visibility, shutdown, Web Locks | snapshots, guest-rpc, dispatch |

`boot.ts` keeps `BootOptions`, `Runtime`, `create` and `boot`, and wires the modules in order. A module receives its dependencies as arguments and does not import a sibling's state.
