# FS card: baton (agent/fs)

Done in this branch (typechecks, `sh -n` passes; NOT yet run on real v86):
- `packages/inbash/src/kernel/guest.ts`: protocol doc + `GuestFs` (`call`, `write`, `watch`) on `Guest.fs`;
  port-1 parser accepts FSRD/FSRP/FSEV; FSRQ/FSWD host frames; pending ops rejected on resetBulk (REAP/handshake).
- `images/alpine/inbashd`: `fsrq` (read/stat/list/mkdir/rm/rename/wbeg/wend/wabort/watch/unwatch),
  `fswd` (append via dd|cat pipeline: always consumes <len>), writer `fsw` (P/B/R/E reply lines on $Q),
  REAP kills watchers (setsid groups, pids in $R/fsw.<tag>).

Probe facts [observed, busybox 1.37 in image]: `stat -c '%F|%s|%a|%u|%g|%Y|%n'` gives
"regular file"/"directory"/"symbolic link"; `mv -T` works; dd stderr line 3 = "N bytes ...";
ash `${#x}` counts chars not bytes (use wc -c); inotifyd `-` prints "<letter>\t<dir>\t<name>",
letters n=create w=close_write c=modify m=moved_from y=moved_to d=delete.

Next (in order):
1. Rebuild image (`bash images/alpine/build.sh`), write `packages/inbash/test/kernel/fs.test.ts`
   with bootMachine + `m.guest.fs` directly (call/write/watch) to shake out the shell first.
2. `src/runtime/fs.ts`: `createFs({ guest: () => Promise<GuestFs>, emit })` implementing FsApi:
   path checks (absolute, no NUL/newline, <=1024 B, strip trailing /), error codes from FSRP body,
   stat parse "%F|%s|%a|%u|%g|%Y" (mode octal, mtimeMs = s*1000), list parse with %n last
   (split first 6 '|', name = basename), readFile concat FSRD chunks and check total from FSRP body,
   writeFile: string/Uint8Array/ReadableStream -> AsyncIterable, incremental SHA-256 (write a small
   one: WebCrypto has no streaming digest), resolve {size, sha256}, emit `fs.write`.
   watch: letters -> kind (n create, w modify, d/D delete, m/y rename; y whose preceding m was a
   `.inbash-w*` temp -> modify; drop events on `.inbash-w*` names).
3. `src/core/events.ts`: `"fs.write": { path; size; sha256 }`.
4. `src/runtime/assemble/fs.ts`: wrap the GuestGate (attach/open/close/kill) to capture the inner
   Guest and readiness; queue fs calls until open; reject after kill. Wire in boot.ts as `runtime.fs`,
   emit via `state.commit("machine:main", {}, [{ type: "fs.write", data }])`; add `fs` to Runtime type
   (assemble/types.ts) and export types from src/index.ts.
5. Tests per packet item 3 (perf ratio vs raw port-1 collect like bridge.test + CI ceiling; 5 MiB
   ReadableStream; rename/rm; stat null; list; watch; event has no content; app `cat` reads it;
   agent run cannot read a 0600 root file). e2e: small block in test/e2e/runtime.test.ts for runtime.fs + event.
6. ARCHITECTURE §12: BUILT + numbers.

Known risks: wbeg/FSWD have no per-chunk ack (errors surface at wend); list breaks on names with
newlines; inotifyd watch is not recursive.
