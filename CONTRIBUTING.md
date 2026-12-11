# Contributing

## Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`. It checks the tag against the package versions, runs the static, unit and real-v86 checks, builds the Alpine image, collects it into `@inbash/image`, dry-runs and then publishes to npm with provenance, in this order: `@inbash/image`, `inbash`, `@inbash/react` (the default image URL points at the npm package, so it goes first). Then it creates the GitHub release (`manifest.json`, `vmlinuz`, `initrd.gz`, `seabios.bin`, `vgabios.bin`, `SHA256SUMS`) as a mirror. The job is safe to re-run: already-published npm versions are skipped and the release is created only if missing, with assets uploaded `--clobber`.

To cut 0.1.0:

1. Merge the release PR so `main` is green on CI.
2. Confirm all three package versions (`packages/image`, `packages/inbash`, `packages/react`) equal the tag (they are already 0.1.0). Set the date on the changelog heading (`## [0.1.0] - YYYY-MM-DD`) in `CHANGELOG.md` and the package changelogs, then commit and merge.
3. Tag the merge commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.
4. After it publishes, open the docs or an example from another origin and check that the default image loads from jsDelivr (browser CORS, [#7](https://github.com/dev-dami/inbash-js/issues/7)).

Requirements:

- Repository secret `NPM_TOKEN`: an npm automation token with publish rights to `@inbash/image`, `inbash` and `@inbash/react`. The release fails at once without it.
- The repository must be public, for npm provenance and public release assets.
- A tag containing `-` (for example `v0.2.0-rc.1`) becomes a GitHub prerelease and is published under the npm `next` tag. Note the default image URL uses the exact version, so prereleases resolve too.
