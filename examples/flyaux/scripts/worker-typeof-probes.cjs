// Turbopack loader for inbash's prebuilt worker files (see next.config.ts).
// Compiled as app client code, environment probes in those files stop telling
// the truth inside a worker: Next folds `typeof window` to "object", and the
// injected `process` polyfill makes `typeof process` "object", so v86 takes its
// DOM and Node code paths and throws. `typeof globalThis.<name>` reads the
// worker's real global, which is what the probes mean, and is never folded.
// Only the globals Next folds or polyfills. Not `module`: libv86.mjs declares its own.
const PROBE = /\btypeof (window|document|process)\b/g;

module.exports = function workerTypeofProbes(source) {
  return source.replace(PROBE, "typeof globalThis.$1");
};
