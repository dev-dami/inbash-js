/**
 * Syntax themes built from the DESIGN.md tokens only. Code is mostly ink:
 * keywords recede to ink-2, comments to idle, and literals take the one
 * accent (paused amber). No red, blue or purple: red means `failed` here.
 */
interface Tokens {
  paper2: string;
  ink: string;
  ink2: string;
  idle: string;
  paused: string;
}

const LIGHT: Tokens = { paper2: "#EAE6DB", ink: "#17160F", ink2: "#5E5A4E", idle: "#7A7566", paused: "#A86200" };
const DARK: Tokens = { paper2: "#191915", ink: "#E9E5D8", ink2: "#A39E8E", idle: "#8C8778", paused: "#F2A93B" };

function theme(name: string, type: "light" | "dark", t: Tokens) {
  return {
    name,
    type,
    colors: { "editor.background": t.paper2, "editor.foreground": t.ink },
    tokenColors: [
      { settings: { foreground: t.ink, background: t.paper2 } },
      { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: t.idle, fontStyle: "italic" } },
      {
        scope: ["keyword", "storage", "storage.type", "storage.modifier", "keyword.operator.new", "keyword.control", "variable.language"],
        settings: { foreground: t.ink2 },
      },
      { scope: ["keyword.operator", "punctuation", "meta.brace"], settings: { foreground: t.ink2 } },
      {
        scope: ["string", "string.template", "punctuation.definition.string", "variable", "entity.name", "support", "meta.object-literal.key"],
        settings: { foreground: t.ink },
      },
      {
        scope: ["constant.numeric", "constant.language", "constant.character", "constant.other", "string.regexp"],
        settings: { foreground: t.paused },
      },
      { scope: ["punctuation.definition.template-expression", "punctuation.section.embedded"], settings: { foreground: t.paused } },
    ],
  };
}

export const inbashLight = theme("inbash-light", "light", LIGHT);
export const inbashDark = theme("inbash-dark", "dark", DARK);
