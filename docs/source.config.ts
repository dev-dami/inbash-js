import { rehypeCodeDefaultOptions } from "fumadocs-core/mdx-plugins";
import { defineConfig } from "fumadocs-mdx/config";
import { inbashDark, inbashLight } from "./lib/shiki-theme";

// Collections are declared with the macro in lib/source.ts (fumadocs-mdx 16).
export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      themes: { light: inbashLight, dark: inbashDark },
      // no language icon: the header strip names the language in text
      icon: false,
      transformers: [
        ...(rehypeCodeDefaultOptions.transformers ?? []),
        {
          name: "inbash:data-language",
          pre(node) {
            node.properties["data-language"] = this.options.lang;
          },
        },
      ],
    },
  },
});
