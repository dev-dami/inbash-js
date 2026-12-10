import { DEFAULT_DATE, sampleSearch } from "@/lib/sample.ts";

const IATA = /^[A-Z]{3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** GET /api/search?from=LOS&to=LHR&date=2026-12-18 -> SearchResponse (sample data). */
export function GET(request: Request): Response {
  const url = new URL(request.url);
  const from = (url.searchParams.get("from") ?? "LOS").toUpperCase();
  const to = (url.searchParams.get("to") ?? "LHR").toUpperCase();
  const date = url.searchParams.get("date") || DEFAULT_DATE;
  if (!IATA.test(from) || !IATA.test(to) || from === to) {
    return Response.json({ error: "from and to must be two different 3-letter IATA codes" }, { status: 400 });
  }
  if (!DATE.test(date)) return Response.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
  return Response.json(sampleSearch(from, to, date), { headers: { "cache-control": "public, max-age=60" } });
}
