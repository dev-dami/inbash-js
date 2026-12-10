# @inbash/image

The default guest image for [`inbash`](https://www.npmjs.com/package/inbash): an Alpine Linux i386 kernel, initrd, BIOS files and a `manifest.json` that names them with sha256 checks.

You do not install this. `inbash` fetches it on first boot from jsDelivr, which serves npm files with CORS headers (GitHub release downloads do not):

```
https://cdn.jsdelivr.net/npm/@inbash/image@<inbash version>/manifest.json
```

Self-host the same files with `new Inbash({ image: { url: "/my/path/manifest.json" } })`.

jsDelivr serves npm files up to 50 MB each; the largest here (`initrd.gz`) is about 10 MB, so it fits. (Its GitHub route caps at 20 MB, which is why this ships through npm.)

The version tracks `inbash`. The binaries are not in git: `scripts/collect.mjs` copies them from `images/alpine/dist` at release time.

## Licences

Our files are MIT. The image contains Linux and Alpine packages under their own licences (mostly GPL, MIT and BSD). See [NOTICE](./NOTICE) for the package list (`PACKAGES.txt` in the published package) and where to get the corresponding source (Alpine's [aports](https://gitlab.alpinelinux.org/alpine/aports) at the pinned versions).
