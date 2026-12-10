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
 * Quoting happens once, at the render edge (`render`), right before the host
 * writes `cmd.sh` into the guest. Nothing upstream ever holds a glued string.
 *
 * This module is pure and has no runtime dependencies so servers can import
 * `inbash/command` to validate, diff, audit or replay commands without v86.
 */

/** A value that may appear in a `sh` hole. Numbers are stringified at tag time. */
export type ShArg = string | number | readonly (string | number)[] | Script;

/** Environment additions for a command. Keys must match /^[A-Za-z_][A-Za-z0-9_]*$/. */
export type Env = Readonly<Record<string, string>>;

interface CommandBase {
  /** Working directory inside the guest. Default `/root`. */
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
 * quoted word per item; a nested Script splices in already quoted.
 * `null`, `undefined`, objects and functions throw `CommandError("bad-arg")`.
 */
export function sh(strings: TemplateStringsArray, ...values: readonly ShArg[]): Script {
  void strings;
  void values;
  throw new Error("not implemented");
}

/** Developer-written shell source with no holes. Same as passing a string. */
export function script(source: string, opts?: CommandBase): Script {
  void source;
  void opts;
  throw new Error("not implemented");
}

/** Build an argv command. */
export function argv(program: string, ...args: (string | number)[]): Argv {
  void program;
  void args;
  throw new Error("not implemented");
}

/** Return a copy with cwd/env/stdin set. Commands are immutable. */
export function withOptions<C extends Command>(command: C, opts: CommandBase): C {
  void command;
  void opts;
  throw new Error("not implemented");
}

/** CommandInput -> Command. Validates shape; throws CommandError. */
export function toCommand(input: CommandInput): Command {
  void input;
  throw new Error("not implemented");
}

/**
 * Render to POSIX sh source. The only place quoting happens.
 * Values are single-quoted (`'` becomes `'\''`). Argv renders as quoted words.
 * cwd/env are rendered as `cd -- '<cwd>' && env -- 'K=V' ...` prefix.
 */
export function render(command: Command): string {
  void command;
  throw new Error("not implemented");
}

/** POSIX single-quote one word. Exposed for tests and the guest CLI. */
export function quote(word: string): string {
  void word;
  throw new Error("not implemented");
}

/** Stable canonical JSON (sorted keys) used for dedup keys, audit and equality. */
export function canonical(command: Command): string {
  void command;
  throw new Error("not implemented");
}

/** Short human label for UIs and logs, e.g. `apk add curl jq sqlite`. Not executable. */
export function describe(command: Command): string {
  void command;
  throw new Error("not implemented");
}

/** Type guard for untrusted JSON (rows from SQLite, BroadcastChannel messages). */
export function isCommand(value: unknown): value is Command {
  void value;
  throw new Error("not implemented");
}

export type CommandErrorCode = "bad-arg" | "bad-shape" | "bad-env-key" | "empty-argv";

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  constructor(code: CommandErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
