/**
 * A dynamic import bundlers cannot see: the specifier is built at runtime and the
 * call carries webpack's and Vite's ignore comments, so browser bundles never try to
 * resolve Node built-ins or pull v86 / sqlite-wasm into the main-thread bundle.
 * Node-only paths. Dependency-free so any module (kernel, runtime/db) can use it.
 * @internal
 */
export const opaqueImport = (...parts: readonly string[]): Promise<unknown> => {
  const spec = parts.join("");
  return import(/* webpackIgnore: true */ /* @vite-ignore */ spec);
};
