import { defineConfig } from "fumadocs-mdx/config";
import { inbashDark, inbashLight } from "./lib/shiki-theme";

// Collections are declared with the macro in lib/source.ts (fumadocs-mdx 16).
export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      themes: { light: inbashLight, dark: inbashDark },
    },
  },
});
