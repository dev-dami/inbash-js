/** The `Inbash` namespace object: the spec's `Inbash.boot(...)` call shape. */
import { boot, create } from "../runtime/boot.ts";

export const Inbash: { readonly boot: typeof boot; readonly create: typeof create } = { boot, create };
