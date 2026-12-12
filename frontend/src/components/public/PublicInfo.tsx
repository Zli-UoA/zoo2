import type { ReactNode } from "react";
import { Link, useHydrated } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ArrowUpIcon, ChevronDownIcon, LifeBuoyIcon, ShieldCheckIcon } from "lucide-react";
import { cn } from "cn";

import { DEFAULT_LOCALE } from "../../lib/i18n/locale";
import { LanguageToggle } from "../i18n/LanguageToggle";
import { useLocale } from "../i18n/LocaleProvider";
import { buttonVariants } from "../ui/button";
import { inlineLinkClassName } from "../ui/external-link";
import { PublicPageContent, PublicPageIntro, publicCardClassName } from "./PublicPage";

const operator = "Zli";
const linkClass = cn(inlineLinkClassName, "underline");

function usePublicInfoTranslation() {
  const hydrated = useHydrated();
  const { locale } = useLocale();
  // 初回描画は事前生成した日本語の本文と一致させ、その後は保存済みの言語に追従する。
  const lang = hydrated ? locale : DEFAULT_LOCALE;
  const { t } = useTranslation(undefined, { lng: lang });
  return { t, lang, hydrated };
}

function PublicInfoLayout({
  page,
  intro,
  children,
}: {
  page: "privacy" | "support";
  intro: ReactNode;
  children: ReactNode;
}) {
  const { t, lang, hydrated } = usePublicInfoTranslation();
  const privacy = page === "privacy";
  const Icon = privacy ? ShieldCheckIcon : LifeBuoyIcon;
  const destination = privacy ? "/support.html" : "/privacy.html";
  return (
    <main id="top" lang={lang} className="min-h-dvh bg-muted text-foreground wrap-anywhere">
      <title>{(privacy ? t("publicInfo.draftTitle") : t("publicInfo.support")) + " | Zoo"}</title>
      <PublicPageContent
        navigation={
          <div className="flex items-center gap-1">
            {hydrated && <LanguageToggle />}
            <Link to={destination} className={buttonVariants({ variant: "outline" })}>
              {privacy ? t("publicInfo.support") : t("publicInfo.shortPrivacy")}
            </Link>
          </div>
        }
      >
        <PublicPageIntro>
          <div className="flex items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted">
              <Icon aria-hidden="true" className="size-5" />
            </span>
            <h1 className="text-lg font-semibold">
              {privacy ? t("publicInfo.privacy") : t("publicInfo.support")}
            </h1>
          </div>
          {intro}
        </PublicPageIntro>
        {children}
        <nav
          aria-label={t("publicInfo.navigation")}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <Link to={destination} className={buttonVariants({ variant: "outline" })}>
            {privacy ? t("publicInfo.support") : t("publicInfo.privacy")}
          </Link>
          <a href="#top" className={buttonVariants({ variant: "ghost" })}>
            <ArrowUpIcon aria-hidden="true" />
            {t("publicInfo.backToTop")}
          </a>
        </nav>
      </PublicPageContent>
    </main>
  );
}

function Question({
  title,
  children,
  open,
}: {
  title: string;
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details className="group" open={open}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-4 text-sm font-medium hover:text-link [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
        />
      </summary>
      <div className="space-y-3 pb-4 text-sm leading-relaxed text-muted-foreground">{children}</div>
    </details>
  );
}

export function SupportPage() {
  const { t } = usePublicInfoTranslation();
  return (
    <PublicInfoLayout
      page="support"
      intro={
        <>
          <p className="text-sm leading-relaxed">{t("publicInfo.supportIntro")}</p>
          <aside
            id="contact"
            aria-labelledby="contact-title"
            className="scroll-mt-6 space-y-3 border-t pt-5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="contact-title" className="font-semibold">
                {t("publicInfo.contactDesk")}
              </h2>
              <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground">
                {t("publicInfo.pending")}
              </span>
            </div>
            <p className="text-sm leading-relaxed">{t("publicInfo.contactPending")}</p>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t("publicInfo.safety")}
            </p>
            <p className="text-sm text-muted-foreground">
              {t("publicInfo.operator")}{" "}
              <strong className="ml-2 font-medium text-foreground">{operator}</strong>
            </p>
          </aside>
        </>
      }
    >
      <section className="space-y-4" aria-labelledby="faq-heading">
        <h2 id="faq-heading" className="font-semibold">
          {t("publicInfo.faq")}
        </h2>
        <div className={cn(publicCardClassName, "divide-y")}>
          <Question title={t("publicInfo.loginQuestion")} open>
            <p>{t("publicInfo.loginAnswer")}</p>
          </Question>
          <Question title={t("publicInfo.muteQuestion")}>
            <p>{t("publicInfo.muteAnswer")}</p>
          </Question>
          <Question title={t("publicInfo.bugQuestion")}>
            <p>{t("publicInfo.bugAnswer")}</p>
          </Question>
          <Question title={t("publicInfo.reportQuestion")}>
            <p>{t("publicInfo.reportAnswer")}</p>
          </Question>
          <Question title={t("publicInfo.deleteQuestion")}>
            <p>{t("publicInfo.deleteAnswer")}</p>
            <p>
              <Link to="/privacy.html" hash="retention" className={linkClass}>
                {t("publicInfo.retentionLink")}
              </Link>
            </p>
          </Question>
        </div>
      </section>
    </PublicInfoLayout>
  );
}

export function PrivacyPage() {
  const { t } = usePublicInfoTranslation();
  const federation = t("home.federationOn");
  const followers = t("home.visibility.followers");
  const sections = [
    {
      id: "account",
      title: t("publicInfo.account"),
      body: (
        <>
          <p>{t("publicInfo.profile")}</p>
          <p>{t("publicInfo.followers")}</p>
          <p>
            {t("publicInfo.publicPosts", {
              visibility: t("home.visibility.public"),
              federation,
            })}
          </p>
          <p>
            {t("publicInfo.unlistedPosts", {
              unlisted: t("home.visibility.unlisted"),
              federation,
              followers,
            })}
          </p>
          <p>{t("publicInfo.delivery", { federation, followers })}</p>
          <h3 className="pt-2 font-semibold">{t("publicInfo.homeImages")}</h3>
          <p>
            {t("publicInfo.imageAccess", {
              off: t("home.federationOff"),
              local: t("home.visibility.local"),
              followers,
            })}
          </p>
          <p>{t("publicInfo.imageExpiry")}</p>
        </>
      ),
    },
    {
      id: "messages",
      title: t("publicInfo.messages"),
      body: (
        <>
          <p>{t("publicInfo.history")}</p>
          <p>{t("publicInfo.encryption")}</p>
        </>
      ),
    },
    {
      id: "integrations",
      title: t("publicInfo.integrations"),
      body: (
        <>
          <h3 className="pt-2 font-semibold">{t("publicInfo.posts")}</h3>
          <p>{t("publicInfo.apps")}</p>
          <p>{t("publicInfo.bots")}</p>
          <h3 className="pt-2 font-semibold">{t("publicInfo.links")}</h3>
          <p>{t("publicInfo.unfurl")}</p>
          <p>{t("publicInfo.preview", { load: t("e2ee.loadPreviews") })}</p>
          <h3 className="pt-2 font-semibold">{t("publicInfo.forms")}</h3>
          <p>{t("publicInfo.formData")}</p>
        </>
      ),
    },
    {
      id: "calls",
      title: t("publicInfo.calls"),
      body: (
        <>
          <h3 className="pt-2 font-semibold">{t("publicInfo.push")}</h3>
          <p>{t("publicInfo.pushIntro")}</p>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("publicInfo.ios")}</li>
            <li>{t("publicInfo.android")}</li>
            <li>{t("publicInfo.web")}</li>
          </ul>
          <h3 className="pt-2 font-semibold">{t("publicInfo.media")}</h3>
          <p>{t("publicInfo.mediaData")}</p>
          <p>{t("publicInfo.metrics")}</p>
          <h3 className="pt-2 font-semibold">{t("publicInfo.devices")}</h3>
          <p>{t("publicInfo.deviceData")}</p>
        </>
      ),
    },
    {
      id: "diagnostics",
      title: t("publicInfo.diagnostics"),
      body: <p>{t("publicInfo.telemetry")}</p>,
    },
    {
      id: "retention",
      title: t("publicInfo.retention"),
      body: (
        <>
          <p>{t("publicInfo.local")}</p>
          <p>{t("publicInfo.notes")}</p>
          <p>{t("publicInfo.retentionPending")}</p>
          <p>{t("publicInfo.withdraw")}</p>
        </>
      ),
    },
    {
      id: "contact",
      title: t("publicInfo.contact"),
      body: (
        <>
          <p>{t("publicInfo.providers", { operator })}</p>
          <p>{t("publicInfo.privacyContact")}</p>
          <Link to="/support.html" hash="contact" className={linkClass}>
            {t("publicInfo.contactDesk")}
          </Link>
        </>
      ),
    },
  ];
  return (
    <PublicInfoLayout
      page="privacy"
      intro={
        <>
          <p className="text-sm leading-relaxed">{t("publicInfo.privacyIntro")}</p>
          <p className="text-sm text-muted-foreground">{t("publicInfo.draft")}</p>
          <nav aria-label={t("publicInfo.contents")} className="space-y-3 border-t pt-5">
            <h2 className="font-semibold">{t("publicInfo.contents")}</h2>
            <ol className="grid gap-x-4 text-sm sm:grid-cols-2">
              {sections.map(({ id, title }) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    className={cn(inlineLinkClassName, "block py-2 hover:underline")}
                  >
                    {title}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </>
      }
    >
      <article className="space-y-4">
        {sections.map(({ id, title, body }) => (
          <section key={id} id={id} className={cn(publicCardClassName, "scroll-mt-6 space-y-3")}>
            <h2 className="font-semibold">{title}</h2>
            <div className="space-y-3 text-sm leading-relaxed">{body}</div>
          </section>
        ))}
      </article>
    </PublicInfoLayout>
  );
}
