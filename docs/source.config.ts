import { rehypeCodeDefaultOptions } from "fumadocs-core/mdx-plugins";
import { defineConfig } from "fumadocs-mdx/config";
import { inbashDark, inbashLight } from "./lib/shiki-theme";

type HNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
  value?: string;
};

const textOf = (n: HNode): string =>
  n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(textOf).join("");

// Copies each header cell's text onto the matching td as data-label, so the
// phone layout (tables stack below 600px) can print the column name per cell.
function rehypeTableLabels() {
  const walk = (node: HNode) => {
    if (node.type === "element" && node.tagName === "table") {
      const rows = (function find(n: HNode, out: HNode[]): HNode[] {
        if (n.type === "element" && n.tagName === "tr") out.push(n);
        else (n.children ?? []).forEach((c) => find(c, out));
        return out;
      })(node, []);
      const cells = (r: HNode) =>
        (r.children ?? []).filter(
          (c) => c.type === "element" && (c.tagName === "th" || c.tagName === "td"),
        );
      const head = rows.find((r) => cells(r).every((c) => c.tagName === "th"));
      if (head) {
        const labels = cells(head).map((c) => textOf(c).trim());
        for (const r of rows) {
          if (r === head) continue;
          cells(r).forEach((c, i) => {
            if (c.tagName === "td" && labels[i]) {
              c.properties = { ...c.properties, "data-label": labels[i] };
            }
          });
        }
      }
    }
    (node.children ?? []).forEach(walk);
  };
  return (tree: HNode) => walk(tree);
}

// Inline code chips: short ones (< 28 chars) stay whole, long ones get data-long and a
// <wbr> after punctuation so they wrap there rather than mid-token (see global.css).
function rehypeChipLength() {
  const walk = (node: HNode, parent?: HNode) => {
    if (
      node.type === "element" &&
      node.tagName === "code" &&
      parent?.tagName !== "pre" &&
      textOf(node).length >= 28
    ) {
      node.properties = { ...node.properties, "data-long": "" };
      if (node.children?.length === 1 && node.children[0].type === "text") {
        const parts = (node.children[0].value ?? "").split(/(?<=[./,:()_\-\[\]])/);
        node.children = parts.flatMap((v, i) => [
          ...(i ? [{ type: "element", tagName: "wbr", properties: {}, children: [] }] : []),
          { type: "text", value: v },
        ]);
      }
    }
    (node.children ?? []).forEach((c) => walk(c, node));
  };
  return (tree: HNode) => walk(tree);
}

// Collections are declared with the macro in lib/source.ts (fumadocs-mdx 16).
export default defineConfig({
  mdxOptions: {
    rehypePlugins: (v) => [rehypeTableLabels, rehypeChipLength, ...v],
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
