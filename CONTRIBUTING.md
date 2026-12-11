# Contributing

## Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`. It checks the tag against the package versions, runs the static, unit and real-v86 checks and builds the Alpine image. It then publishes to GitHub Packages (`npm.pkg.github.com`) with the job's `GITHUB_TOKEN`, in this order: `@dev-dami/inbash`, then `@dev-dami/inbash-react`. Then it creates the GitHub release (`manifest.json`, `vmlinuz`, `initrd.gz`, `seabios.bin`, `vgabios.bin`, `SHA256SUMS`) as a mirror, and deploys the image to GitHub Pages under `image/v<version>/` (the default image URL points there). The job is safe to re-run: already-published versions are skipped and the release is created only if missing, with assets uploaded `--clobber`. A Pages deploy replaces the whole site, so the workflow rebuilds the tree from every release's assets and earlier versions keep their image.

There is no `NPM_TOKEN`: GitHub Packages only accepts packages scoped to the repository owner (`@dev-dami`) and publishes with `GITHUB_TOKEN`. There is no npm provenance on GitHub Packages.

To cut 0.1.0:

1. Merge the release PR so `main` is green on CI.
2. Confirm both package versions (`packages/inbash`, `packages/react`) equal the tag (they are already 0.1.0). Set the date on the changelog heading (`## [0.1.0] - YYYY-MM-DD`) in `CHANGELOG.md` and the package changelogs, then commit and merge.
3. Make the repository public and set Settings > Pages > Source: GitHub Actions (Pages is not available for private repositories on a free plan; without it the workflow warns and skips the image deploy).
4. Tag the merge commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.
5. After it publishes, open the docs or an example from another origin and check that the default image loads from `https://dev-dami.github.io/inbash-js/image/v0.1.0/manifest.json` (browser CORS).

Installing needs a token even for public packages. Consumers add `@dev-dami:registry=https://npm.pkg.github.com` and `//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}` to `.npmrc`, with a token that has `read:packages`.

Requirements:

- The repository must be public for Pages (and for public release assets).
- A tag containing `-` (for example `v0.2.0-rc.1`) becomes a GitHub prerelease and is published under the `next` dist-tag. Note the default image URL uses the exact version, so prereleases resolve too.
