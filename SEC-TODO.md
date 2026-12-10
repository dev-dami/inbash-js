# SEC-a TODO (handoff)
- Check the full kernel-suite result (bridge perf ratio, guest-protocol, machine, sec). It was still running at handoff; command: `npx vitest run --project kernel` in packages/inbash.
- Read the su overhead line ("SEC su overhead: ...") from a verbose run of test/kernel/sec.test.ts.
- The sec.test.ts forged-frame control (`stat` of B's channel shows root:inbN 2750) is committed but has not been run yet.
- Hardening, not done: mount /proc with `hidepid=2` in images/alpine/inittab so run A cannot see B's pids or cmdlines; add a `[ -d /proc/<pidB> ]` check to the forged-frame test. Rebuild with images/alpine/build.sh.
- Open: agent umask is 022 in a shared /tmp, so files one agent run writes there can be read by other runs. Consider umask 077 or a per-run TMPDIR.
- Open: `GuestRpcCall.run` is optional because src/runtime/assemble/guest-rpc.ts and src/testing/index.ts construct calls and are outside the SEC-a Limits. SEC-b can make it required.

# SEC-a3 TODO (handoff, items 1-6 of .bench/notes/sec-a3.md not yet implemented)
Measured on v86 [observed]: spawn overhead before = agent 2176 ms vs app 598 ms (+1578 ms).
In-guest costs: sweep()'s /proc uid scan 2.1 s per pass (busybox `read` is byte-at-a-time), per-run channel mkdir/chgrp/chown/mkfifo chain 324 ms,
su 114 ms, one fork 60 ms, `find / /tmp /dev/shm -xdev` 744 ms, `find /tmp /var/tmp /dev/shm` 176 ms.
Guest kernel has: SysV IPC (/proc/sysvipc), mqueue fs, cgroup2 with the pids controller + cgroup.kill (6.12), unshare -i. busybox has ipcrm, flock (no -w), nice, install.
Verified: `install -d -m 2750 -g inbN` keeps setgid; flock works on a FIFO opened 0<>; `ulimit -u 128; ulimit -n 256` in the su string holds and can't be raised;
an agent can't write /sys/fs/cgroup/cgroup.procs; no world-writable non-sticky path on / -xdev.
Helper for tests: test/kernel/fixtures/sechelper.c (+ .b64, 696-byte i386 static): `opath <path> <prog...>` parks O_PATH at fd 7 then execs; `ipc` makes shm/msg/sem + mq "secq".
Planned design:
1. CLI (agent): count n first; `exec 6<>$c/w; flock 6`; `{ echo "$$ $n"; printf fields; printf value; [stdin] cat $c/t/$$.q; } > $c/q`; `exec 6>&-`. q is FIFO 0620 root:inbN,
   held 0<> by the relay; relay reads the header, checks owner, n<=MAX, then `dd iflag=fullblock,count_bytes count=$n` from fd 0 into $S, verifies dd's byte count == n
   (else drop: a short staged file would desync port 1). No /proc/<pid>/fd/7. Test: opath helper on /dev/ttyS0 + forged header; a concurrent app run must still finish.
2. Kill via cgroup2: mount cgroup2 in inittab, `+pids`, /sys/fs/cgroup/inbN with pids.max=128; the setsid sh writes $$ to cgroup.procs before exec su; at exit `echo 1 > cgroup.kill`,
   wait for `populated 0` (fork-free `read -t 0.02 <> sleep.fifo`); fall back to sweep() (return 1 after 20 rounds). Failure -> `$U/inbN` = "q <id>", relay killed, no find/rm, log.
   Also replace do_reap's sweep scan (2 s) with cgroup kills.
3. IPC: fork-free scan of /proc/sysvipc/{shm,msg,sem} (uid col 8/8/5, cuid 10/10/7), ipcrm only when found; mount mqueue at /dev/mqueue (inittab), include it in find.
4. Dockerfile: `test -z "$(find / -xdev \( -perm -0002 -type f -o -perm -0002 -type d ! -perm -1000 \))"`; reset uses `nice -n 19 find / /tmp /dev/shm /dev/mqueue -xdev -user U -delete`.
5. Relay waits while >= 4 `$S/<id>.*.dd` staged; /tmp `size=` in inittab (check biggest test outputs first: $P/<id>/out lives 60 s in /tmp); document in §11.
6. Warm pool: per-uid channel $C/inbN + persistent relay (pid in $D/rl/inbN), provisioned nice'd in the background after READY, claims via `set -C` (O_EXCL);
   spawn = claim + `mv $C/inbN $C/<id>` (keeps per-run dir names, so a late reply can never land in the next run's dir) + su. After EXIT, in the background:
   kill relay, IPC clean, find, rm $C/<id> $S/<id>.*, re-provision (new q inode drops any bytes a run left in the pipe), then free the claim. The relay reads the run id from $U/inbN.

# SEC-a5 (items 5 and 4 done; item 6 dropped)
Decided (lead): item 6 (warm uid pool) DROPPED: spawn overhead is already +170 ms (target < 400 ms) after the cgroup change; SEC-a4-item6-wip.patch deleted.
5: relay PEND=4 in-flight markers ($S/<id>.<pid>.dd, truncated by the reader on the reply); /tmp size=25%, /tmp/inbash its own 25% tmpfs, each channel $C/<id> its own 12m tmpfs (with 64m/24m the fill test hung in the 128 MB guest; memory pressure assumed) (guest kernel has no CONFIG_TMPFS_QUOTA, so per-uid quota was not possible).
4: Dockerfile asserts no world-writable non-sticky file/dir on / -xdev; ufind() deletes the uid's files on / /tmp /dev/shm /dev/mqueue with find -P -xdev (nice'd).

# SEC-a4 handoff (items 1, 2, 3 done and committed; 6, 5, 4 remain)
Done [observed, sec.test.ts 11/11]: 1 in-band FIFO request (no /proc/<pid>/fd/7), 2 cgroup2 inbN pids.max 128 + cgroup.kill + quarantine + ulimit -u 128 -n 256, 3 SysV/mqueue cleanup.
Spawn overhead after item 2 (sweep gone from the EXIT path) [observed, 5 runs]: +106, +231, +330, +195, +170 ms (before: +1578..+1846). Target < 400 ms already met; item 6 is optional perf.
Item 6 WIP (UNTESTED, not applied): SEC-a4-item6-wip.patch (git apply). Has prov/claim/pool/pick, per-uid relay reading the run id from $U/inbN, mv $C/inbN -> $C/<id>, re-provision after EXIT.
Still missing in it: start `pool &` after `emit READY` (save pid in $D/pool.pid); do_reap must kill $D/rl/<u> relays of claimed uids (not $x/relay), kill the pool job,
keep idle $C/inbN of unclaimed uids, rm claimed uids' $D/rl + $C/inbN, and restart `pool &` after ACK; prune's "$C"/*/*.n also matches idle inbN dirs (harmless).
5: relay waits while >= 4 $S/<id>.*.dd staged; /tmp size= in inittab. 4: Dockerfile world-writable assertion; reset find over / -xdev (+/dev/mqueue) by uid, nice'd.
Final: bridge.test.ts, guest-protocol.test.ts, --project e2e, typecheck; ARCHITECTURE.md §11.
Notes: cgroup dirs are 0700 (agent umask 077 in inbashd), so agents cannot read their own pids.max; zombies awaiting init's reap are dead (tests count non-Z).
