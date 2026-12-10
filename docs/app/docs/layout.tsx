import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { Sidebar, SidebarProvider, useSidebar } from "fumadocs-ui/layouts/docs/slots/sidebar";
import type { ReactNode } from "react";
import { MenuTrigger, ThemeText } from "@/components/docs-chrome";
import { baseOptions } from "@/lib/layout.shared";
import { source } from "@/lib/source";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      tree={source.getPageTree()}
      {...baseOptions()}
      searchToggle={{ enabled: false }}
      themeSwitch={{ enabled: false }}
      sidebar={{ collapsible: false, footer: <ThemeText /> }}
      slots={{
        searchTrigger: false,
        themeSwitch: false,
        sidebar: { provider: SidebarProvider, root: Sidebar, trigger: MenuTrigger, useSidebar },
      }}
    >
      {children}
    </DocsLayout>
  );
}
