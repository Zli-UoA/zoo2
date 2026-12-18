import { createFileRoute } from "@tanstack/react-router";
import { PrivacyPage } from "../components/public/PublicInfo";

export const Route = createFileRoute("/privacy.html")({
  head: () => ({
    meta: [{ name: "robots", content: "noindex" }],
  }),
  component: PrivacyPage,
});
