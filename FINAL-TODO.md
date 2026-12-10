# FINAL-TODO
- Item 7: V86_CAPS.bulk stays false. Real v86 bulk group timed out: both virtio ports carry agent framing, so no free raw bulk channel; needs a guest sink or a third port.
- Item 11: CLI flock -w timeout dropped: busybox flock has no -w (broke sec tests). Use a read -t loop or timeout wrapper instead.
- Re-run: --project kernel (full) and --project e2e after the last change; only sec.test.ts re-verified green.
- Item 3 untested on real v86; item 12 inbash-source documented in ARCHITECTURE.md, not moved.
