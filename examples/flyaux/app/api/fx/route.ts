import { FX } from "@/lib/sample.ts";

/** GET /api/fx -> FxResponse (sample rates, units per 1 USD). */
export function GET(): Response {
  return Response.json(FX, { headers: { "cache-control": "public, max-age=300" } });
}
