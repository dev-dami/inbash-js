#!/usr/bin/env bash
# Build images/alpine/dist/{vmlinuz,initrd.gz,seabios.bin,vgabios.bin,manifest.json}.
# Needs Docker with BuildKit. Exports files only; no image is tagged.
# Builds are cached by input hash under $INBASH_CACHE (default ~/.cache/inbash/images);
# dist/ holds hard links (or copies) of the cached files and is never committed.
set -euo pipefail
cd "$(dirname "$0")"
CACHE=${INBASH_CACHE:-$HOME/.cache/inbash/images}
AGENT_VERSION=$(sed -n 's/^VERSION=//p' inbashd)
# Every build input is hashed: Dockerfile (base digests + apk pins), guest files,
# this script and fetch-bios.sh (BIOS commit + sha256 pins).
# INBASH_UID_POOL (agent-trust pool users, default 32) is an input too.
POOL=${INBASH_UID_POOL:-32}
case $POOL in ''|*[!0-9]*|0) echo "INBASH_UID_POOL must be a positive integer" >&2; exit 1;; esac
key=$( { cat Dockerfile inittab inbashd inbash build.sh fetch-bios.sh; echo "uidpool=$POOL"; } | sha256sum | cut -c1-16)
out=$CACHE/alpine-$key
bios=$CACHE/bios
mkdir -p "$CACHE"
start=$(date +%s)
if [ ! -f "$out/initrd.gz" ]; then
  rm -rf "$out.tmp"
  DOCKER_BUILDKIT=1 docker build --target dist --build-arg INBASH_UID_POOL="$POOL" --output "type=local,dest=$out.tmp" .
  rm -rf "$out" && mv "$out.tmp" "$out"
  echo "build: $(( $(date +%s) - start ))s -> $out"
else
  echo "build: cached $out"
fi
sh ./fetch-bios.sh "$bios"

rm -rf dist && mkdir dist
for f in vmlinuz initrd.gz packages.txt kernel.release; do ln -f "$out/$f" dist/$f 2>/dev/null || cp "$out/$f" dist/$f; done
for f in seabios.bin vgabios.bin; do ln -f "$bios/$f" dist/$f 2>/dev/null || cp "$bios/$f" dist/$f; done

art() { printf '{"path":"%s","sha256":"%s","bytes":%s}' "$1" "$(sha256sum "dist/$1" | cut -d' ' -f1)" "$(stat -c %s "dist/$1")"; }
initrd_bytes=$(stat -c %s dist/initrd.gz)
mib=$((1024 * 1024))
min=$(( ( (64 * mib + initrd_bytes + 16 * mib - 1) / (16 * mib) ) * 16 * mib ))
pkgs=$(awk '{ sub(/-[0-9][^-]*-r[0-9]+$/, ""); printf "%s\"%s\"", (NR > 1 ? "," : ""), $0 }' dist/packages.txt)
cat > dist/manifest.json <<EOF
{
  "schema": 1,
  "id": "alpine-3.21-i386-inbash$AGENT_VERSION-$key",
  "arch": "i386",
  "kernel": $(art vmlinuz),
  "initrd": $(art initrd.gz),
  "bios": { "seabios": $(art seabios.bin), "vgabios": $(art vgabios.bin), "v86Commit": "$(cat "$bios/v86-commit")" },
  "cmdline": "console=ttyS0 rdinit=/sbin/init quiet loglevel=1",
  "agentVersion": "$AGENT_VERSION",
  "packages": [$pkgs],
  "minMemoryBytes": $min,
  "uidPool": $POOL
}
EOF
ls -la dist
du -shL dist
