# @inbash/react

React hooks and headless components for [inbash](https://github.com/dev-dami/inbash-js/tree/main/packages/inbash). `InbashProvider` boots one runtime per scope outside React, so StrictMode double mounts and remounts reuse the same machine. `useController` subscribes to any controller, and `ControllerVerbs` renders one unstyled button per verb that is legal right now.

## Install

```sh
npm install @inbash/react inbash react
```

ESM only. React 19, `inbash` ^0.1.0. The bundle is marked `"use client"`.

## Quick start

```tsx
import { ControllerVerbs, InbashProvider, useController, useRuntime } from "@inbash/react";
import { v86Driver } from "inbash";
import type { BootOptions, Process } from "inbash";
import { useState } from "react";

const options: BootOptions = {
  image: { url: "/image/manifest.json" },
  kernel: v86Driver({ wasmUrl: "/v86.wasm" }),
};

export function App() {
  return (
    <InbashProvider options={options} fallback={<p>booting…</p>}>
      <Runner />
    </InbashProvider>
  );
}

function Runner() {
  const runtime = useRuntime();
  const [proc, setProc] = useState<Process | null>(null);
  const snap = useController(proc);
  return (
    <>
      <button onClick={() => setProc(runtime.exec("sleep 30; echo done"))}>run</button>
      {proc && <ControllerVerbs controller={proc} />}
      <p>{snap?.status}</p>
    </>
  );
}
```

Also exported: `useBoot` (boot progress and errors), `useMachine`, `useVerbs`, `useEvents`, `EventLog`, `ProcessOutput` and `useStoreKey`. Agent runs and root setup use the same `exec` options as in the core package (`{ trust: "app" }` for `apk add`, `grants` for agent runs); see the [runtime docs](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/security.mdx).

## Docs

[Getting started, React section](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/index.mdx), [controllers](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/controllers.mdx), [browser limits](https://github.com/dev-dami/inbash-js/blob/main/docs/content/docs/browser-limits.mdx).

## Limits

- The runtime runs in the browser tab; during server rendering `InbashProvider` renders `fallback` only.
- The hooks inherit the runtime's limits: one tab per storage scope ([#2](https://github.com/dev-dami/inbash-js/issues/2)), the default image is served from npm via jsDelivr (verify browser CORS on first release ([#7](https://github.com/dev-dami/inbash-js/issues/7))). See the [changelog](./CHANGELOG.md).
- `useBoot` reads its options once; changing them later does not reboot.

## License

MIT. The runtime it drives bundles third-party code; see `inbash`'s THIRD_PARTY_NOTICES.md.
