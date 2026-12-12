# Contributing to Inbash

## Start locally

Use Node 24 to match CI and the pnpm version pinned in [package.json](package.json). From the repository root, install the workspace and run the unit suites.

```sh
pnpm install --frozen-lockfile
pnpm --filter @dev-dami/inbash test
pnpm --filter @dev-dami/inbash-react test
```

The workspace links both packages locally. You can run these tests without downloading Alpine or setting up a GitHub Packages token.

## Pick a starting point

| Area | Files | Focused check |
| --- | --- | --- |
| Runtime | [Source](packages/inbash/src) and [tests](packages/inbash/test) | `pnpm --filter @dev-dami/inbash exec vitest run -c vitest.store.config.ts` for store changes |
| React | [Hooks and components](packages/react/src) | `pnpm --filter @dev-dami/inbash-react test` |
| Docs | [MDX pages](docs/content/docs) | `pnpm --filter docs run check:apis` checks imports in examples |
| Browser demo | [Flyaux](examples/flyaux) | Build both packages and prepare the image below, then run `pnpm --filter flyaux dev` |

For changes to the Linux guest, build your local image with `bash images/alpine/build.sh`. For runtime work, you can also use the [release image](README.md#try-it-from-source). Run a real guest test with the image in `images/alpine/dist`.

```sh
pnpm --filter @dev-dami/inbash --filter @dev-dami/inbash-react run build
INBASH_IMAGE="$PWD/images/alpine/dist" pnpm --filter @dev-dami/inbash exec vitest run --project e2e
```

## Send a change

Run `pnpm check:static` for the same build, generated version check, type checks, package validation, dependency graph, tree shaking, consumer smoke test and docs checks as CI. Unit and guest tests run separately.

Describe the behavior you changed, include a regression test for bug fixes and list the checks you ran. For a browser issue, include the browser version, storage mode and steps to reproduce. Remove tokens and private data from logs.

## Releasing

1. Update both package versions and date the root and package changelogs. Build and commit the regenerated `packages/inbash/src/version.ts`.
2. Check that CI passes on the release commit and that Pages uses GitHub Actions as its source.
3. Tag that commit with the package version prefixed by `v` and push the tag. A version containing a hyphen publishes under `next` as a prerelease.
4. Verify the release assets and load the versioned manifest from a different origin to check CORS.

Pushing a `v*` tag runs `.github/workflows/release.yml`. It checks the tag against the package versions, runs the static, unit and real-v86 checks and builds the Alpine image. It then publishes to GitHub Packages (`npm.pkg.github.com`) with the job's `GITHUB_TOKEN`, in this order: `@dev-dami/inbash`, then `@dev-dami/inbash-react`. Then it creates the GitHub release (`manifest.json`, `vmlinuz`, `initrd.gz`, `seabios.bin`, `vgabios.bin`, `SHA256SUMS`) as a mirror, and deploys the image to GitHub Pages under `image/v<version>/` (the default image URL points there). The job is safe to re-run: already-published versions are skipped and the release is created only if missing, with assets uploaded `--clobber`. A Pages deploy replaces the whole site, so the workflow rebuilds the tree from every release's assets and earlier versions keep their image.

There is no `NPM_TOKEN`: GitHub Packages only accepts packages scoped to the repository owner (`@dev-dami`) and publishes with `GITHUB_TOKEN`. There is no npm provenance on GitHub Packages.
