import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as group, expect, it } from "vitest";
import {
  type Command,
  CommandError,
  type ShArg,
  argv,
  canonical,
  describe,
  isCommand,
  quote,
  render,
  script,
  sh,
  toCommand,
  withOptions,
} from "../../src/core/command.ts";

/** mulberry32: small seeded PRNG so the fuzz run is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ASTRAL = ["\u{1F600}", "\u{1D54F}", "\u{10348}", "\u{1F468}\u200D\u{1F469}", "\u{10FFFD}"];
const NASTY = [...ASTRAL, "'", '"', "\n", "$", "`", "\\", " ", "*", "?", "-", "~", "#", ";", "&", "|", "(", ")", "{", "}", "!", "\t", "\r", "%", "\x7f", "\xff", "$(id)", "'\\''"];

function randomWord(rand: () => number): string {
  const len = Math.floor(rand() * 24);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += rand() < 0.4 ? NASTY[Math.floor(rand() * NASTY.length)] : String.fromCharCode(1 + Math.floor(rand() * 0xff));
  }
  return out;
}

/** Run rendered source in the host shell; return the NUL-separated words it printed. */
function runWords(source: string, cwd?: string): Buffer[] {
  const out = execFileSync("/bin/sh", ["-c", source], { cwd });
  const words: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === 0) {
      words.push(out.subarray(start, i));
      start = i + 1;
    }
  }
  expect(start).toBe(out.length);
  return words;
}

const bytes = (s: string): Buffer => Buffer.from(s, "utf8");

const SEEDS = [0x1b45, 1, 0xdeadbeef, 42, 0x7fffffff, 2026];

group("sh fuzz: rendered scripts round-trip through /bin/sh", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: 300 random args (bytes 0x01-0xFF, astral chars, quotes, newlines, $, backticks, arrays, nested Script) arrive byte-exact`, () => {
      const rand = rng(seed);
      let total = 0;
      let astral = 0;
      while (total < 300) {
        const holes: ShArg[] = [];
        const expected: string[] = [];
        const n = 1 + Math.floor(rand() * 12);
        for (let i = 0; i < n; i++) {
          const pick = rand();
          if (pick < 0.6) {
            const w = randomWord(rand);
            holes.push(w);
            expected.push(w);
          } else if (pick < 0.75) {
            const n = Math.floor(rand() * 1e6) - 5e5;
            holes.push(n);
            expected.push(String(n));
          } else if (pick < 0.9) {
            const arr = Array.from({ length: Math.floor(rand() * 4) }, () => randomWord(rand));
            holes.push(arr);
            expected.push(...arr);
          } else {
            const a = randomWord(rand);
            const b = [randomWord(rand), randomWord(rand)];
            holes.push(sh`${a} ${b}`);
            expected.push(a, ...b);
          }
        }
        total += expected.length;
        astral += expected.filter((w) => /[\u{10000}-\u{10FFFF}]/u.test(w)).length;
        // Equivalent to sh`printf '%s\0' ${h0} ${h1} ... ${hn}`.
        const parts = ["printf '%s\\0' ", ...holes.slice(1).map(() => " "), ""];
        const cmd = sh(Object.assign([...parts], { raw: parts }) as unknown as TemplateStringsArray, ...holes);
        if (expected.length === 0) continue;
        expect(runWords(render(cmd))).toEqual(expected.map(bytes));
        // The same words through argv.
        const asArgv = argv("printf", "%s\\0", ...expected);
        expect(runWords(render(asArgv))).toEqual(expected.map(bytes));
      }
      expect(total).toBeGreaterThanOrEqual(300);
      expect(astral).toBeGreaterThan(0);
    });
  }
});

group("command data", () => {
  it("a plain string is a Script with no holes", () => {
    expect(toCommand("apk add curl")).toEqual({ kind: "script", template: ["apk add curl"], args: [] });
    expect(script("apk add curl")).toEqual({ kind: "script", template: ["apk add curl"], args: [] });
    expect(render(toCommand("echo hi"))).toBe("echo hi");
  });

  it("sh keeps template text raw and args structured", () => {
    const f = ".[] | select(.x)";
    const s = sh`jq -c ${f} ${["a b", 3]}`;
    expect(s).toEqual({ kind: "script", template: ["jq -c ", " ", ""], args: [f, ["a b", "3"]] });
    expect(sh`printf '%s\n'`.template).toEqual(["printf '%s\\n'"]);
  });

  it("NUL in an arg throws CommandError(bad-arg)", () => {
    const thrown = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (e) {
        return e;
      }
      return undefined;
    };
    for (const fn of [
      () => sh`echo ${"a\0b"}`,
      () => sh`echo ${["ok", "a\0b"]}`,
      () => argv("echo", "a\0b"),
      () => quote("\0"),
      () => render({ kind: "script", template: ["echo ", ""], args: ["a\0"] }),
    ]) {
      const e = thrown(fn);
      expect(e).toBeInstanceOf(CommandError);
      expect((e as CommandError).code).toBe("bad-arg");
    }
  });

  it("rejects empty cwd and lone surrogates with CommandError(bad-arg)", () => {
    const badArg = expect.objectContaining({ name: "CommandError", code: "bad-arg" });
    expect(() => withOptions(script("ls"), { cwd: "" })).toThrow(badArg);
    expect(() => render({ kind: "argv", argv: ["ls"], cwd: "" })).toThrow(badArg);
    expect(isCommand({ kind: "argv", argv: ["ls"], cwd: "" })).toBe(false);
    for (const lone of ["\uD800", "a\uDC00b", "\uDBFF", "x\uDFFF"]) {
      expect(() => sh`echo ${lone}`).toThrow(badArg);
      expect(() => sh`echo ${["ok", lone]}`).toThrow(badArg);
      expect(() => argv("echo", lone)).toThrow(badArg);
      expect(() => argv(lone)).toThrow(badArg);
      expect(() => quote(lone)).toThrow(badArg);
      expect(() => withOptions(script("x"), { cwd: `/tmp/${lone}` })).toThrow(badArg);
      expect(() => withOptions(script("x"), { env: { A: lone } })).toThrow(badArg);
      expect(() => script(`echo ${lone}`)).toThrow(badArg);
      expect(isCommand({ kind: "script", template: ["echo ", ""], args: [lone] })).toBe(false);
    }
    // A well-formed surrogate pair is fine.
    expect(render(argv("echo", "\u{1F600}"))).toBe("'echo' '\u{1F600}'");
  });

  it("rejects non-values in holes", () => {
    const bad: unknown[] = [null, undefined, true, {}, () => 1, Number.NaN, Number.POSITIVE_INFINITY];
    for (const v of bad) {
      expect(() => sh`echo ${v as ShArg}`).toThrow(CommandError);
    }
    expect(() => argv("")).toThrow(expect.objectContaining({ code: "empty-argv" }));
  });

  it("env/cwd render with export and cd for both argv and script", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "k2-")));
    const env = { A: "x'y $z", B_2: "line\nbreak" };
    const s = withOptions(sh`printf '%s\0' "$A" "$B_2" "$PWD"`, { cwd: dir, env });
    const src = render(s);
    expect(src).not.toMatch(/\benv\b/);
    expect(src).toContain("export A=");
    expect(runWords(src)).toEqual([bytes(env.A), bytes(env.B_2), bytes(dir)]);

    const a = withOptions(argv("sh", "-c", 'printf "%s\\0" "$A" "$PWD"'), { cwd: dir, env });
    expect(runWords(render(a))).toEqual([bytes(env.A), bytes(dir)]);

    // A multi-line script body keeps its env for every line.
    const multi = withOptions(script("printf '%s\\0' \"$A\"\nprintf '%s\\0' \"$A\""), { env });
    expect(runWords(render(multi))).toEqual([bytes(env.A), bytes(env.A)]);

    // cd failure stops the command.
    const missing = withOptions(script("echo ran"), { cwd: join(dir, "nope") });
    expect(() => execFileSync("/bin/sh", ["-c", render(missing)], { stdio: "pipe" })).toThrow();
  });

  it("rejects bad env keys", () => {
    expect(() => withOptions(script("x"), { env: { "A-B": "1" } })).toThrow(expect.objectContaining({ code: "bad-env-key" }));
    expect(() => render({ kind: "argv", argv: ["x"], env: { "1A": "v" } })).toThrow(expect.objectContaining({ code: "bad-env-key" }));
  });

  it("canonical() is stable under key order", () => {
    const one: Command = { kind: "script", template: ["jq ", ""], args: ["x"], env: { B: "2", A: "1" }, cwd: "/tmp" };
    const two: Command = { cwd: "/tmp", env: { A: "1", B: "2" }, args: ["x"], template: ["jq ", ""], kind: "script" };
    expect(canonical(one)).toBe(canonical(two));
    expect(canonical(one)).toBe('{"args":["x"],"cwd":"/tmp","env":{"A":"1","B":"2"},"kind":"script","template":["jq ",""]}');
    expect(canonical(argv("a", 1))).not.toBe(canonical(argv("a", "1", "")));
  });

  it("isCommand guards untrusted JSON", () => {
    expect(isCommand(JSON.parse(JSON.stringify(sh`a ${["b", "c"]} ${sh`d ${"e"}`}`)))).toBe(true);
    expect(isCommand(argv("ls", "-la"))).toBe(true);
    for (const bad of [
      null,
      "ls",
      { kind: "argv", argv: [] },
      { kind: "argv", argv: [1] },
      { kind: "script", template: ["a"], args: ["b"] },
      { kind: "script", template: ["a", ""], args: [{}] },
      { kind: "script", template: ["a"], args: [], env: { "bad key": "v" } },
      { kind: "script", template: ["a"], args: [], extra: 1 },
      { kind: "shell", template: ["a"], args: [] },
    ]) {
      expect(isCommand(bad)).toBe(false);
    }
    expect(() => toCommand({ kind: "argv", argv: [] } as unknown as Command)).toThrow(CommandError);
  });

  it("describe() gives a short readable label", () => {
    expect(describe(toCommand("apk add curl jq sqlite"))).toBe("apk add curl jq sqlite");
    expect(describe(sh`jq -c ${".[] | .x"} ${"/data/f.json"}`)).toBe("jq -c '.[] | .x' /data/f.json");
    expect(describe(argv("ls", "-la", "my dir"))).toBe("ls -la 'my dir'");
    expect(describe(script("x".repeat(300))).length).toBeLessThanOrEqual(80);
  });
});
