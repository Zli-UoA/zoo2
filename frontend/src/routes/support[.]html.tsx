import { createFileRoute } from "@tanstack/react-router";
import { SupportPage } from "../components/public/PublicInfo";

export const Route = createFileRoute("/support.html")({
  head: () => ({
    meta: [{ name: "robots", content: "noindex" }],
  }),
  component: SupportPage,
});
