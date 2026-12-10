import defaultMdxComponents from "fumadocs-ui/mdx";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Ledger } from "@/components/ledger";
import { Status } from "@/components/mark";
import { StateDiagram } from "@/components/state-diagram";
import { source } from "@/lib/source";

const components = { ...defaultMdxComponents, Ledger, Status, StateDiagram };

/** Eyebrow per page: section number in the nav order, plus where the content comes from. */
const EYEBROW: Record<string, string> = {
  "": "§0 · getting started",
  exec: "§1 · primitive",
  cron: "§2 · primitive",
  store: "§3 · primitive",
  net: "§4 · primitive",
  controllers: "§5 · contract · from ARCHITECTURE.md §3 and core/controller.ts",
  "durable-cron": "§6 · guarantees",
  "browser-limits": "§7 · limits",
};

/** Pages whose right rail shows a ledger above the table of contents. */
const RAIL: Record<string, true> = { controllers: true };

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const key = (params.slug ?? []).join("/");
  const eyebrow = EYEBROW[key];
  const rail = RAIL[key] ? <Ledger title="ledger · cancel cascade" /> : null;

  return (
    <DocsPage toc={page.data.toc} tableOfContent={{ header: rail }} breadcrumb={{ enabled: false }}>
      {eyebrow ? <p className="ib-eyebrow">{eyebrow}</p> : null}
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX components={components} />
      </DocsBody>
    </DocsPage>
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
