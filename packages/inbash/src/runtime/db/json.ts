import type { Json } from "../../core/ops.ts";
import { DbError } from "./types.ts";

function check(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (Number.isFinite(value)) return;
    throw new DbError("not-json", `${path}: non-finite number`);
  }
  if (typeof value !== "object") throw new DbError("not-json", `${path}: ${typeof value} is not JSON`);
  if (seen.has(value)) throw new DbError("not-json", `${path}: cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item: unknown, i) => check(item, `${path}[${i}]`, seen));
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new DbError("not-json", `${path}: not a plain object`);
    for (const [k, v] of Object.entries(value)) check(v, `${path}.${k}`, seen);
  }
  seen.delete(value);
}

/** JSON text for a value JSON represents exactly; DbError "not-json" otherwise. */
export function toJsonText(value: unknown): string {
  check(value, "$", new Set());
  return JSON.stringify(value);
}

function sortKeys(value: Json): Json {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out: { [key: string]: Json } = {};
  for (const k of Object.keys(value).sort()) {
    const v = (value as { readonly [key: string]: Json })[k];
    if (v !== undefined) out[k] = sortKeys(v);
  }
  return out;
}

/** Canonical JSON text (sorted keys, no whitespace) of JSON text. */
export function canonicalJsonText(text: string): string {
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    throw new DbError("not-json", "command is not JSON text");
  }
  return JSON.stringify(sortKeys(parsed));
}
