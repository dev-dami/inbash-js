# inbash

Local-first compute runtime for agentic web applications: real Linux processes, durable cron, a persistent store and a policy gateway, inside the browser.

Status: pre-release. The API may change.

## Install

```sh
npm install inbash
```

ESM only. Node 22 or later, or a modern browser bundler.

## Entry points

- `inbash`: the runtime (`create`, `boot`, `Inbash`) plus every public type.
- `inbash/command`: command builders (`sh`, `script`, `argv`, ...) with no runtime dependencies. Import from here to keep v86 and SQLite out of a bundle that only builds commands.
- `inbash/testing`: `createTestGuest()`, a scripted guest for tests.

## License

MIT
