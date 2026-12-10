/**
 * Host side of the guest `inbash fetch` RPC:
 *
 *   inbash fetch <url> [-X METHOD] [-H 'k: v']... [--data @-|<text>]
 *
 * The argv becomes a net.fetch Op dispatched with origin `guest:<processId>`
 * (guest policy list, credential headers stripped), and the result becomes a
 * JSON-safe frame. Wiring it to the agent's RPC line is a later card.
 */
import type { RequestSpec } from "../../core/ops.ts";
import { NetError } from "../network.ts";
import type { Net } from "./gateway.ts";

export type GuestFetchFrame =
  | {
      readonly v: 1;
      readonly ok: true;
      readonly status: number;
      readonly headers: readonly (readonly [string, string])[];
      /** Base64 of the UTF-8 body. */
      readonly body: string;
      readonly cache: string;
    }
  | { readonly v: 1; readonly ok: false; readonly code: string; readonly message: string };

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

export class GuestUsageError extends Error {
  readonly code = "usage";
}

const USAGE = "usage: inbash fetch <url> [-X METHOD] [-H 'name: value']... [--data @-|text]";

/** Pure: argv (with or without the leading `fetch`) plus stdin text -> RequestSpec. Throws GuestUsageError. */
export function parseGuestFetch(argv: readonly string[], stdin: string = ""): RequestSpec {
  const args = argv[0] === "fetch" ? argv.slice(1) : [...argv];
  let url: string | undefined;
  let method: Method | undefined;
  const headers: [string, string][] = [];
  let body: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new GuestUsageError(`${arg} needs a value. ${USAGE}`);
      return v;
    };
    if (arg === "-X" || arg === "--request") {
      const m = value().toUpperCase();
      if (!(METHODS as readonly string[]).includes(m)) throw new GuestUsageError(`unsupported method ${m}. ${USAGE}`);
      method = m as Method;
    } else if (arg === "-H" || arg === "--header") {
      const h = value();
      const colon = h.indexOf(":");
      if (colon <= 0) throw new GuestUsageError(`bad header ${h}. ${USAGE}`);
      headers.push([h.slice(0, colon).trim(), h.slice(colon + 1).trim()]);
    } else if (arg === "-d" || arg === "--data") {
      const d = value();
      body = d === "@-" ? stdin : d;
    } else if (arg.startsWith("-")) {
      throw new GuestUsageError(`unknown option ${arg}. ${USAGE}`);
    } else if (url === undefined) {
      url = arg;
    } else {
      throw new GuestUsageError(`extra argument ${arg}. ${USAGE}`);
    }
  }
  if (url === undefined) throw new GuestUsageError(USAGE);
  const spec: { -readonly [K in keyof RequestSpec]: RequestSpec[K] } = { url };
  if (method !== undefined) spec.method = method;
  if (headers.length > 0) spec.headers = headers;
  if (body !== undefined) spec.body = body;
  return spec;
}

/** Run one guest fetch RPC through the gateway. Never throws: failures come back as `ok: false` frames. */
export async function handleGuestFetch(
  net: Pick<Net, "submit">,
  processId: string,
  argv: readonly string[],
  stdin: Uint8Array | string = "",
): Promise<GuestFetchFrame> {
  try {
    const text = typeof stdin === "string" ? stdin : new TextDecoder().decode(stdin);
    const spec = parseGuestFetch(argv, text);
    const res = await net.submit(spec, `guest:${processId}`);
    return { v: 1, ok: true, status: res.status, headers: res.headers, body: toBase64(new TextEncoder().encode(res.body)), cache: res.cache };
  } catch (error) {
    const code = error instanceof NetError || error instanceof GuestUsageError ? error.code : "error";
    return { v: 1, ok: false, code, message: error instanceof Error ? error.message : String(error) };
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
