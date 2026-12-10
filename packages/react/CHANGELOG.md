# Changelog

All notable changes to `@inbash/react` are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); before 1.0, minor versions may change the API.

## [0.1.0] - Unreleased

First release. Peer dependencies: `inbash` ^0.1.0, `react` ^19.

### Added

- `InbashProvider`, `useRuntime`, `useBoot`, `useMachine`: one runtime per scope, held outside React so StrictMode remounts reuse it.
- `useController`, `useVerbs`, `ControllerVerbs`: subscribe to any controller and render one unstyled button per verb that is legal now.
- `useEvents`, `EventLog`, `ProcessOutput`: the ordered event stream and process output.
- `useStoreKey`: subscribe to one store key.
- Client bundle marked `"use client"`; published manifest without the workspace-only `inbash-source` condition.

### Known limits

- The runtime lives in the browser tab; server rendering shows `fallback` only.
- Inherits the runtime's limits: one tab per storage scope ([#2](https://github.com/dev-dami/inbash-js/issues/2)), the default image is served from npm via jsDelivr (verify browser CORS on first release ([#7](https://github.com/dev-dami/inbash-js/issues/7))). See the [full list](https://github.com/dev-dami/inbash-js/blob/main/CHANGELOG.md).

[0.1.0]: https://github.com/dev-dami/inbash-js/releases/tag/v0.1.0
