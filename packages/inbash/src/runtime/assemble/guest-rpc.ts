/**
 * The router for calls from the in-guest `inbash` CLI. A guest reaches exactly two
 * things: the store (store.* calls, mapped and validated by the store runtime) and the
 * net gateway (net.fetch, under origin `guest:<processId>` so policy applies). It has
 * no dispatch and no handler table, so a guest can never reach control ops, exec or cron.
 */
import type { Json, RequestSpec } from "../../core/ops.ts";
import type { ExecRpcRouter } from "../exec/index.ts";
import type { Net } from "../net/index.ts";
import { isStoreRpc, type StoreRuntime } from "../store/index.ts";

const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

export interface GuestRpcDeps {
  readonly store: Pick<StoreRuntime, "guestRpc">;
  readonly net: Pick<Net, "submit">;
}

export function createGuestRpc({ store, net }: GuestRpcDeps): ExecRpcRouter {
  return async (processId, request) => {
    if (isStoreRpc(request)) return store.guestRpc({ n: 0, from: processId, rpc: request });
    const method = request.method.toUpperCase();
    if (!METHODS.has(method)) return { ok: false, code: "bad-request", message: `unsupported method ${request.method}` };
    const spec: RequestSpec = {
      url: request.url,
      method: method as NonNullable<RequestSpec["method"]>,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
    };
    const res = await net.submit(spec, `guest:${processId ?? "unknown"}`);
    const value: Json = { status: res.status, headers: res.headers.map(([k, v]) => [k, v]), body: res.body };
    return { ok: true, value };
  };
}
