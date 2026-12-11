# Third-party notices

Inbash is MIT-licensed (see `LICENSE`). It depends on, or fetches at runtime, the third-party software below. This file lists each component, its licence and where its source is.

## npm dependencies

| Component | Version | Licence | Source |
|---|---|---|---|
| v86 | 0.5.494 | BSD-2-Clause (full text below) | https://github.com/copy/v86 |
| @sqlite.org/sqlite-wasm | 3.54.1-build1 | Apache-2.0 | https://github.com/sqlite/sqlite-wasm |
| croner | as pinned in `pnpm-lock.yaml` | MIT | https://github.com/hexagon/croner |

### v86: BSD-2-Clause

```
Copyright (c) 2012, The v86 contributors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

`images/alpine/Dockerfile` is adapted from v86's `tools/docker/alpine` under the same licence.

## Guest image (not in the npm package)

The guest image (`images/alpine/dist`: kernel, initramfs, BIOS files) is never published inside the npm package. `images/alpine/build.sh` builds it, and the runtime fetches it by URL and sha256 from the image manifest. Its components keep their own licences.

### SeaBIOS and VGA BIOS: LGPL-3.0

`seabios.bin` and `vgabios.bin` are the prebuilt binaries from the v86 repository, `bios/` at commit `3d290f2fcdde31e41a70374fc87fc6ba19bc6849` (the commit npm v86 0.5.494 was built from). `images/alpine/fetch-bios.sh` downloads them and checks their sha256. Both are built from SeaBIOS (`vgabios.bin` is SeaBIOS's VGA BIOS, SeaVGABIOS), licensed LGPL-3.0.

- Upstream source: https://www.seabios.org/ (git: https://review.coreboot.org/seabios.git, mirror https://github.com/coreboot/seabios)
- Binaries as used: https://github.com/copy/v86/tree/3d290f2fcdde31e41a70374fc87fc6ba19bc6849/bios

### Alpine Linux 3.21 (i386) packages

The initramfs is Alpine Linux 3.21.0 for i386 plus the packages below, at the versions pinned in `images/alpine/Dockerfile`. Licences are as declared by Alpine's package metadata (`apk list -I`). The licence is mixed; GPL components are unmodified Alpine binaries. Their source is available from Alpine's aports tree (https://gitlab.alpinelinux.org/alpine/aports, branch `3.21-stable`) and from https://dl-cdn.alpinelinux.org/alpine/v3.21/.

| Package | Licence |
|---|---|
| `linux-virt-6.12.120-r0` (kernel `vmlinuz` and the virtio modules only) | GPL-2.0-only |
| `alpine-baselayout-3.6.8-r0` | GPL-2.0-only |
| `alpine-baselayout-data-3.6.8-r0` | GPL-2.0-only |
| `alpine-keys-2.5-r0` | MIT |
| `alpine-release-3.21.0-r0` | MIT |
| `apk-tools-2.14.6-r2` | GPL-2.0-only |
| `brotli-libs-1.1.1-r0` | MIT |
| `busybox-1.37.0-r8` | GPL-2.0-only |
| `busybox-binsh-1.37.0-r8` | GPL-2.0-only |
| `c-ares-1.34.9-r0` | MIT |
| `ca-certificates-bundle-20241010-r0` | MPL-2.0 AND MIT |
| `curl-8.14.1-r3` | curl |
| `jq-1.8.2-r0` | MIT |
| `libcrypto3-3.3.2-r4` | Apache-2.0 |
| `libcurl-8.14.1-r3` | curl |
| `libidn2-2.3.7-r0` | GPL-2.0-or-later OR LGPL-3.0-or-later |
| `libncursesw-6.5_p20241006-r3` | X11 |
| `libpsl-0.21.5-r3` | MIT |
| `libssl3-3.3.2-r4` | Apache-2.0 |
| `libunistring-1.2-r0` | GPL-2.0-or-later OR LGPL-3.0-or-later |
| `musl-1.2.5-r8` | MIT |
| `musl-utils-1.2.5-r8` | MIT AND BSD-2-Clause AND GPL-2.0-or-later |
| `ncurses-terminfo-base-6.5_p20241006-r3` | X11 |
| `nghttp2-libs-1.69.0-r0` | MIT |
| `oniguruma-6.9.9-r0` | BSD-2-Clause |
| `readline-8.2.13-r0` | GPL-3.0-or-later |
| `scanelf-1.3.8-r1` | GPL-2.0-only |
| `sqlite-3.48.0-r4` | blessing (public domain) |
| `ssl_client-1.37.0-r8` | GPL-2.0-only |
| `zlib-1.3.1-r2` | Zlib |
| `zstd-libs-1.6.0-r1` | BSD-3-Clause OR GPL-2.0-or-later |

The authoritative list for a built image is `packages.txt` next to its manifest (`apk info -v` inside the image).
