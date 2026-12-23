import { createFileRoute } from "@tanstack/react-router";
import { ZapRoute } from "../components/apps/zap/Zap";

export const Route = createFileRoute("/_shell/zap")({ component: ZapRoute });
