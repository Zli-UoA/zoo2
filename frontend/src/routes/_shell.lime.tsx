import { createFileRoute } from "@tanstack/react-router";
import { LimeRoute } from "../components/apps/lime/Lime";

export const Route = createFileRoute("/_shell/lime")({ component: LimeRoute });
