#!/bin/sh
# npm v86 ships no BIOS. Fetch SeaBIOS + VGA BIOS from the v86 repo at the commit
# npm v86 0.5.494 was built from (its package.json version is 0.5.494+g3d290f2)
# and verify sha256. Usage: fetch-bios.sh <dest-dir>
set -eu
V86_COMMIT=3d290f2fcdde31e41a70374fc87fc6ba19bc6849
SEABIOS_SHA256=73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98
VGABIOS_SHA256=a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880
D=${1:?usage: fetch-bios.sh <dest-dir>}
mkdir -p "$D"
for f in seabios.bin vgabios.bin; do
  case $f in seabios.bin) want=$SEABIOS_SHA256 ;; *) want=$VGABIOS_SHA256 ;; esac
  if [ ! -f "$D/$f" ] || [ "$(sha256sum "$D/$f" | cut -d' ' -f1)" != "$want" ]; then
    curl -sfL "https://raw.githubusercontent.com/copy/v86/$V86_COMMIT/bios/$f" -o "$D/$f.tmp"
    got=$(sha256sum "$D/$f.tmp" | cut -d' ' -f1)
    [ "$got" = "$want" ] || { echo "fetch-bios: $f sha256 $got != $want" >&2; rm -f "$D/$f.tmp"; exit 1; }
    mv "$D/$f.tmp" "$D/$f"
  fi
done
echo "$V86_COMMIT" > "$D/v86-commit"
