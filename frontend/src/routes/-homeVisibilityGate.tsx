import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useHomeVisible } from "../lib/homeVisibility";

/** 設定でホームを隠しているときは、ホームの画面（投稿・ユーザーを含む）を開かずチャンネル一覧へ戻す。 */
export function HomeVisibilityGate({ children }: { children: ReactNode }) {
  return useHomeVisible() ? children : <Navigate to="/" replace />;
}
