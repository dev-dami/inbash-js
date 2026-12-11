import { SearchApp } from "@/components/SearchApp.tsx";
import { DEFAULT_DATE, FX, sampleSearch } from "@/lib/sample.ts";
import { CURRENCIES } from "@/lib/types.ts";
import type { Currency } from "@/lib/types.ts";

type Params = Promise<Record<string, string | string[] | undefined>>;

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export default async function Page({ searchParams }: { searchParams: Params }) {
  const p = await searchParams;
  const code = (v: string | undefined, d: string) => (v && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : d);
  const from = code(one(p.from), "LOS");
  let to = code(one(p.to), "LHR");
  if (to === from) to = from === "LHR" ? "LOS" : "LHR";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(one(p.date) ?? "") ? one(p.date)! : DEFAULT_DATE;
  const cur = one(p.cur)?.toUpperCase();
  const currency: Currency = CURRENCIES.find((c) => c === cur) ?? "GBP";
  // Same payload the API routes serve; rendered on the server so the first paint has rows.
  return <SearchApp search={sampleSearch(from, to, date)} fx={FX} currency={currency} />;
}
