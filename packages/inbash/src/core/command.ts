/**
 * Commands are data. A Command is what a guest process runs; it is quoted,
 * serialisable (JSON) and can be stored, replayed, scheduled and audited.
 *
 * There are exactly two shapes:
 *  - `argv`: a program and its arguments. No shell involved.
 *  - `script`: POSIX sh source kept as a *template* (literal text written by a
 *    developer) plus *args* (values that are always quoted when rendered).
 *
 * Invariant: every byte of a rendered script is either developer-written
 * template text or a single-quoted value. There is no `unsafe`/`raw` escape.
 * Composition happens by nesting a Script as an arg (it splices in already
 * rendered and quoted).
 *
 * Every string (args, template text, cwd, env values) must be well-formed
 * UTF-16 with no NUL; a lone surrogate or NUL throws `CommandError("bad-arg")`.
 * An empty `cwd` is also `bad-arg`.
 *
 * Quoting stops the shell from reading a value as syntax; it does not stop the
 * *program* from reading a value that starts with `-` as an option. Guarding
 * against option injection is the caller's job: put `--` before untrusted
 * operands (`` sh`rm -- ${path}` ``, `argv("grep", "--", pattern, file)`).
 *
 * Quoting happens once, at the render edge (`render`), right before the host
 * sends it to the guest (`RUN <id> <b64 script>`). Nothing upstream ever holds a glued string.
 *
 * This module is pure and has no runtime dependencies so servers can import
 * `@dev-dami/inbash/command` to validate, diff, audit or replay commands without v86.
 */

/** A value that may appear in a `sh` hole. Numbers are stringified at tag time. */
export type ShArg = string | number | readonly (string | number)[] | Script;

/** Environment additions for a command. Keys must match /^[A-Za-z_][A-Za-z0-9_]*$/. */
export type Env = Readonly<Record<string, string>>;

interface CommandBase {
  /** Working directory inside the guest. Default `/root`. Must not be empty. */
  readonly cwd?: string;
  /** Environment additions. Never inherits host env. */
  readonly env?: Env;
  /** UTF-8 stdin written to the process, then closed. */
  readonly stdin?: string;
}

/** Run a program directly: `["jq", "-c", ".[]", "/data/f.json"]`. */
export interface Argv extends CommandBase {
  readonly kind: "argv";
  readonly argv: readonly [program: string, ...args: string[]];
}

/** Arg as stored: numbers already stringified, nested scripts kept structured. */
export type ScriptArg = string | readonly string[] | Script;

/**
 * Shell source as template + quoted args.
 * `script("apk add curl")` is `{ template: ["apk add curl"], args: [] }`.
 * `` sh`jq ${f} ${file}` `` is `{ template: ["jq ", " ", ""], args: [f, file] }`.
 * Always `template.length === args.length + 1`.
 */
export interface Script extends CommandBase {
  readonly kind: "script";
  readonly template: readonly string[];
  readonly args: readonly ScriptArg[];
}

export type Command = Argv | Script;

/**
 * What public APIs accept. A bare string becomes a Script with no holes:
 * it is still data, marked as developer-written shell source.
 */
export type CommandInput = Command | string;


/**
 * Tagged template. Interpolations are always quoted; arrays expand to one
 * quoted word per item; a nested Script splices in already quoted (it must not
 * carry cwd/env/stdin of its own). Template text is kept raw, as written
 * (`` sh`printf '%s\n'` `` keeps the backslash for the shell), like `String.raw`.
 * `null`, `undefined`, booleans, objects, functions, non-finite numbers and
 * strings containing NUL or a lone surrogate throw `CommandError("bad-arg")`.
 */
export function sh(strings: TemplateStringsArray, ...values: readonly ShArg[]): Script {
  return checked({ kind: "script", template: [...strings.raw], args: values.map(hole) });
}

/** Developer-written shell source with no holes. Same as passing a string. */
export function script(source: string, opts: CommandBase = {}): Script {
  return checked({ ...opts, kind: "script", template: [source], args: [] });
}

/** Build an argv command. */
export function argv(program: string, ...args: (string | number)[]): Argv {
  return checked({ kind: "argv", argv: [program, ...args.map(word)] });
}

/** Return a copy with cwd/env/stdin set (each replaces the old value). Commands are immutable. */
export function withOptions<C extends Command>(command: C, opts: CommandBase): C {
  return checked({ ...command, ...opts });
}

/** CommandInput -> Command. Validates shape; throws CommandError. */
export function toCommand(input: CommandInput): Command {
  return typeof input === "string" ? script(input) : checked(input);
}

/**
 * Render to POSIX sh source. The only place quoting happens.
 * Values are single-quoted (`'` becomes `'\''`). Argv renders as quoted words.
 * cwd and env become leading lines, so they hold for every line of a script:
 *
 *   cd -- '/data' || exit
 *   export KEY='value'
 *   <body>
 *
 * stdin is not part of the source; the guest receives it separately on `RUN`.
 */
export function render(command: Command): string {
  checked(command);
  const lines: string[] = [];
  if (command.cwd !== undefined) lines.push(`cd -- ${quote(command.cwd)} || exit`);
  for (const [key, value] of Object.entries(command.env ?? {}).sort(byKey)) lines.push(`export ${key}=${quote(value)}`);
  lines.push(body(command, quote));
  return lines.join("\n");
}

/** POSIX single-quote one word. Exposed for tests and the guest CLI. */
export function quote(word: string): string {
  const p = text(word, "an argument");
  if (p) throw new CommandError(...p);
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Stable canonical JSON (sorted keys) used for dedup keys, audit and equality. */
export function canonical(command: Command): string {
  return JSON.stringify(command, (_key, value: unknown) =>
    isRecord(value) ? Object.fromEntries(Object.entries(value).sort(byKey)) : value,
  );
}

/** Short human label for UIs and logs, e.g. `apk add curl jq sqlite`. Not executable. */
export function describe(command: Command): string {
  const text = body(command, (w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : quote(w.replaceAll("\0", ""))))
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/** Type guard for untrusted JSON (rows from SQLite, BroadcastChannel messages). */
export function isCommand(value: unknown): value is Command {
  return problem(value) === null;
}

export type CommandErrorCode = "bad-arg" | "bad-shape" | "bad-env-key" | "empty-argv";

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  constructor(code: CommandErrorCode, message: string) {
    super(message);
    this.name = "CommandError";
    this.code = code;
  }
}

type Problem = readonly [CommandErrorCode, string];

const ARGV_KEYS = new Set(["kind", "argv", "cwd", "env", "stdin"]);
const SCRIPT_KEYS = new Set(["kind", "template", "args", "cwd", "env", "stdin"]);
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checked<C>(value: C): C {
  const found = problem(value);
  if (found) throw new CommandError(...found);
  return value;
}

/** A `sh` hole value as stored. */
function hole(value: unknown): ScriptArg {
  if (Array.isArray(value)) return value.map(word);
  if (isRecord(value) && value["kind"] === "script") return value as unknown as Script;
  return word(value);
}

function word(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") {
    const p = text(value, "an argument");
    if (p) throw new CommandError(...p);
    return value;
  }
  throw new CommandError("bad-arg", `cannot use ${value === null ? "null" : typeof value} ${String(value)} as an argument`);
}

function body(command: Command, quoteWord: (word: string) => string): string {
  if (command.kind === "argv") return command.argv.map(quoteWord).join(" ");
  let out = command.template[0] ?? "";
  command.args.forEach((arg, i) => {
    const text = typeof arg === "string" ? quoteWord(arg) : "kind" in arg ? body(arg, quoteWord) : arg.map(quoteWord).join(" ");
    out += text + (command.template[i + 1] ?? "");
  });
  return out;
}

/** The single validator behind isCommand, toCommand and render. null when valid. */
function problem(value: unknown, nested = false): Problem | null {
  if (!isRecord(value)) return ["bad-shape", "a command must be an object"];
  const keys = value["kind"] === "argv" ? ARGV_KEYS : value["kind"] === "script" ? SCRIPT_KEYS : null;
  if (!keys) return ["bad-shape", `unknown command kind ${String(value["kind"])}`];
  for (const key of Object.keys(value)) if (!keys.has(key)) return ["bad-shape", `unknown command key ${key}`];
  const { cwd, env, stdin } = value;
  if (nested && (cwd !== undefined || env !== undefined || stdin !== undefined)) {
    return ["bad-arg", "a nested Script cannot carry cwd, env or stdin"];
  }
  if (cwd !== undefined) {
    const p = text(cwd, "cwd");
    if (p) return p;
    if (cwd === "") return ["bad-arg", "cwd must not be empty"];
  }
  if (stdin !== undefined && typeof stdin !== "string") return ["bad-shape", "stdin must be a string"];
  if (env !== undefined) {
    if (!isRecord(env)) return ["bad-shape", "env must be an object"];
    for (const [key, v] of Object.entries(env)) {
      if (!ENV_KEY.test(key)) return ["bad-env-key", `bad env key ${JSON.stringify(key)}`];
      const p = text(v, `env ${key}`);
      if (p) return p;
    }
  }
  return value["kind"] === "argv" ? argvProblem(value["argv"]) : scriptProblem(value["template"], value["args"]);
}

function argvProblem(list: unknown): Problem | null {
  if (!Array.isArray(list)) return ["bad-shape", "argv must be an array"];
  if (list.length === 0 || list[0] === "") return ["empty-argv", "argv needs a program"];
  for (const item of list) {
    const p = text(item, "argv item");
    if (p) return p;
  }
  return null;
}

function scriptProblem(template: unknown, args: unknown): Problem | null {
  if (!Array.isArray(template) || !Array.isArray(args) || template.length !== args.length + 1) {
    return ["bad-shape", "a script needs template.length === args.length + 1"];
  }
  for (const part of template) {
    const p = text(part, "template");
    if (p) return p;
  }
  for (const arg of args) {
    const p = Array.isArray(arg) ? arg.map((w) => text(w, "argument")).find((x) => x !== null) ?? null
      : isRecord(arg) ? problem(arg, true)
      : text(arg, "argument");
    if (p) return p;
  }
  return null;
}

function text(value: unknown, what: string): Problem | null {
  if (typeof value !== "string") return ["bad-shape", `${what} must be a string`];
  if (value.includes("\0")) return ["bad-arg", `${what} contains a NUL byte`];
  if (!wellFormed(value)) return ["bad-arg", `${what} contains a lone surrogate`];
  return null;
}

/** `String.prototype.isWellFormed` (ES2024), with a `u`-regex fallback for older engines. */
function wellFormed(value: string): boolean {
  const native = (value as { isWellFormed?: () => boolean }).isWellFormed;
  return typeof native === "function" ? native.call(value) : !/[\uD800-\uDFFF]/u.test(value);
}
