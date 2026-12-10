import { defineConfig } from "fumadocs-mdx/config";

// Collections are declared with the macro in lib/source.ts (fumadocs-mdx 16).
export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      themes: { light: "github-light", dark: "vesper" },
    },
  },
});
