import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

export function PublicPageContent({
  children,
  navigation,
}: {
  children: ReactNode;
  navigation?: ReactNode;
}) {
  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-6 sm:py-12">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/"
          aria-label="Zoo"
          className="inline-flex items-center gap-2.5 text-4xl font-extrabold leading-none tracking-tighter text-foreground"
        >
          <img src="/icons/zoo.svg" alt="" width={40} height={40} className="size-10 rounded-xl" />
          <span>
            Zoo<span className="text-primary">.</span>
          </span>
        </Link>
        {navigation}
      </header>
      {children}
    </div>
  );
}

export function PublicPageIntro({ children }: { children: ReactNode }) {
  return <section className="space-y-4 rounded-2xl border bg-card p-5 sm:p-8">{children}</section>;
}

export const publicCardClassName = "rounded-2xl border bg-card p-5 sm:p-6";
