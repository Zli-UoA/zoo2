import { createFileRoute } from "@tanstack/react-router";
import { SupportPage } from "../components/public/PublicInfo";

export const Route = createFileRoute("/support.html")({
  head: () => ({
    meta: [{ title: "お問い合わせ | Zoo" }, { name: "robots", content: "noindex" }],
  }),
  component: SupportPage,
});
