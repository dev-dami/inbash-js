# SEC-a TODO (handoff)
- Check the full kernel-suite result (bridge perf ratio, guest-protocol, machine, sec). It was still running at handoff; command: `npx vitest run --project kernel` in packages/inbash.
- Read the su overhead line ("SEC su overhead: ...") from a verbose run of test/kernel/sec.test.ts.
- The sec.test.ts forged-frame control (`stat` of B's channel shows root:inbN 2750) is committed but has not been run yet.
- Hardening, not done: mount /proc with `hidepid=2` in images/alpine/inittab so run A cannot see B's pids or cmdlines; add a `[ -d /proc/<pidB> ]` check to the forged-frame test. Rebuild with images/alpine/build.sh.
- Open: agent umask is 022 in a shared /tmp, so files one agent run writes there can be read by other runs. Consider umask 077 or a per-run TMPDIR.
- Open: `GuestRpcCall.run` is optional because src/runtime/assemble/guest-rpc.ts and src/testing/index.ts construct calls and are outside the SEC-a Limits. SEC-b can make it required.
