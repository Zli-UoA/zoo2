import { cn } from "cn";

export const sidebarItemSizeClassName = "h-9 text-sm md:h-8";

export function sidebarItemClassName(active: boolean, unread: boolean): string {
  return cn(
    "group flex min-w-0 items-center gap-2 rounded-md px-2 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
    sidebarItemSizeClassName,
    active
      ? cn("bg-brand-muted text-brand-muted-foreground", unread ? "font-bold" : "font-semibold")
      : unread
        ? "font-semibold text-sidebar-foreground hover:bg-sidebar-accent"
        : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
  );
}
