import { findNeighbour } from "fumadocs-core/page-tree";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import { TOCProvider } from "fumadocs-ui/layouts/docs/page/slots/toc";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { CSSProperties } from "react";
import { MdxPre } from "@/components/code-block";
import { Contents, ContentsRow, PageNav, Section } from "@/components/docs-chrome";
import { Ledger } from "@/components/ledger";
import { PageLedger } from "@/components/page-ledger";
import { Status } from "@/components/mark";
import { StateDiagram } from "@/components/state-diagram";
import { PAGE_LEDGERS } from "@/lib/ledgers";
import { source } from "@/lib/source";

const components = { ...defaultMdxComponents, pre: MdxPre, Ledger, PageLedger, Status, StateDiagram };

/** Section number per page, in the nav order, and where the content comes from. */
const SECTION: Record<string, { n: string; from: string }> = {
  "": { n: "0", from: "getting started" },
  exec: { n: "1", from: "primitive" },
  cron: { n: "2", from: "primitive" },
  store: { n: "3", from: "primitive" },
  fs: { n: "6", from: "host API · from runtime.fs" },
  net: { n: "4", from: "primitive" },
  security: { n: "5", from: "trust · from ARCHITECTURE.md §11 and core/ops.ts" },
  controllers: { n: "7", from: "contract · from ARCHITECTURE.md §3 and core/controller.ts" },
  kernels: { n: "8", from: "contract · from ARCHITECTURE.md §4a and kernel/adapter.ts" },
  "durable-cron": { n: "9", from: "guarantees" },
  "browser-limits": { n: "10", from: "limits" },
};


function keyOf(url: string) {
  return url.replace(/^\/docs\/?/, "");
}

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const key = (params.slug ?? []).join("/");
  const sec = SECTION[key];
  const ledger = PAGE_LEDGERS[key];
  const rail = ledger ? <Ledger title={ledger.title} lines={ledger.lines} /> : null;

  const { previous, next } = findNeighbour(source.getPageTree(), page.url);
  const label = (item: typeof previous) =>
    item ? { ...item, name: <>{SECTION[keyOf(item.url)] ? `§${SECTION[keyOf(item.url)].n} ` : ""}{item.name}</> } : undefined;

  return (
    <Section value={sec?.n ?? ""}>
      <DocsPage
        toc={page.data.toc}
        style={sec ? ({ "--ib-sec": `"${sec.n}"` } as CSSProperties) : undefined}
        data-numbered={sec ? "" : undefined}
        tableOfContent={{ header: rail }}
        breadcrumb={{ enabled: false }}
        footer={{ items: { previous: label(previous), next: label(next) } }}
        slots={{
          toc: { provider: TOCProvider, main: Contents, popover: ContentsRow },
          footer: PageNav,
        }}
      >
        {sec ? (
          <p className="ib-eyebrow">
            §{sec.n} · {sec.from}
          </p>
        ) : null}
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsDescription>{page.data.description}</DocsDescription>
        <DocsBody>
          <MDX components={components} />
        </DocsBody>
      </DocsPage>
    </Section>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: { params: Promise<{ slug?: string[] }> }): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();
  return { title: page.data.title, description: page.data.description };
}
