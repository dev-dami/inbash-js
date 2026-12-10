import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { Mark } from "@/components/mark";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: <Mark />,
      url: "/",
    },
  };
}
