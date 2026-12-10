# Contributing

## Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`. It checks the tag against the package versions, runs the static, unit and real-v86 checks, builds the Alpine image, creates the GitHub release (`manifest.json`, `vmlinuz`, `initrd.gz`, `seabios.bin`, `vgabios.bin`, `SHA256SUMS`) and publishes `inbash` then `@inbash/react` to npm with provenance.

To cut 0.1.0:

1. Merge the release PR so `main` is green on CI.
2. Set `version` to `0.1.0` in `packages/inbash/package.json` and `packages/react/package.json`, then commit and merge.
3. Tag the merge commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.

Requirements:

- Repository secret `NPM_TOKEN`: an npm automation token with publish rights to `inbash` and `@inbash/react`. The release fails at once without it.
- The repository must be public, for npm provenance and public release assets.
- A tag containing `-` (for example `v0.2.0-rc.1`) becomes a GitHub prerelease and is published under the npm `next` tag.
