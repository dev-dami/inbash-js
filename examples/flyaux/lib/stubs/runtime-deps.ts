/**
 * Build stub for the machine's heavy dependencies (v86, its wasm, sqlite-wasm).
 * Card F0 never boots a machine (`useBoot(null)`), but `@inbash/react` imports
 * the runtime, and Turbopack cannot bundle v86's Node branches (fs, perf_hooks)
 * or sqlite-wasm's dynamic worker import. next.config.ts aliases them here.
 * Card B2 removes the aliases and serves the real assets.
 */
function notInF0(): never {
  throw new Error("flyaux: the Inbash machine is not wired until card B2");
}
export const V86 = notInF0;
export default notInF0;
