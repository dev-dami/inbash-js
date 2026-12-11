import { Ledger } from "@/components/ledger";
import { PAGE_LEDGERS } from "@/lib/ledgers";

/** A page's ledger (lib/ledgers.ts), shown inline without replay. */
export function PageLedger({ page }: { page: string }) {
  const spec = PAGE_LEDGERS[page];
  return spec ? <Ledger title={spec.title} lines={spec.lines} replay={false} /> : null;
}
