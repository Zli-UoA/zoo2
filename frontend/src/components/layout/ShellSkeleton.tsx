import { cn } from "cn";
import type { ReactNode } from "react";

import { Skeleton } from "../ui/skeleton";
import { PaneHeader } from "./PaneHeader";

const SIDEBAR_ROWS = [0, 1, 2, 3, 4, 5];

/** シェルのデータ購読が始まるまでのプレースホルダ。3ペインの形だけをなぞる。 */
export function ShellSkeleton({
  rail = <div className="w-14 shrink-0 border-r bg-sidebar md:w-16" />,
  sidebar,
  sidebarClassName = "hidden md:flex",
  mainClassName = "flex",
  startup = false,
}: {
  rail?: ReactNode;
  /** 差し込む場合、その中身はスケルトンではなく実要素として出す。 */
  sidebar?: ReactNode;
  sidebarClassName?: string;
  mainClassName?: string;
  startup?: boolean;
}) {
  return (
    <div
      data-app-shell
      data-startup-shell={startup ? "" : undefined}
      className="flex h-dvh w-full overflow-hidden bg-background text-foreground"
    >
      {rail}
      <div
        aria-hidden={sidebar ? undefined : "true"}
        className={cn(
          "min-h-0 w-72 max-w-full shrink-0 flex-col gap-2 border-r p-3",
          sidebarClassName,
          startup && "max-md:min-w-0 max-md:flex-1",
        )}
      >
        {sidebar ?? (
          <>
            <Skeleton className="h-6 w-24" />
            {SIDEBAR_ROWS.map((row) => (
              <Skeleton key={row} className="h-9 w-full rounded-lg" />
            ))}
          </>
        )}
      </div>
      <div aria-hidden="true" className={cn("min-w-0 flex-1 flex-col", mainClassName)}>
        <PaneHeader>
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
        </PaneHeader>
        <div className="flex flex-1 flex-col gap-3 p-4">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-3/4 rounded-lg" />
          <Skeleton className="h-16 w-1/2 rounded-lg" />
        </div>
      </div>
    </div>
  );
}
