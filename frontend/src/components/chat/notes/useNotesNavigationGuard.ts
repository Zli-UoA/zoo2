import { useCallback, useEffect, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";

import { subscribeAuthSessionEnded } from "../../../lib/auth";

export interface NotesNavigationBlockInput {
  readonly authSessionEnded: boolean;
  readonly canRead: boolean;
  readonly nextIsNotesInternal: boolean;
  readonly saving: boolean;
  readonly dirty: boolean;
}

export type NotesNavigationBlockDecision = "allow" | "blockSilent" | "blockWithConfirm";

export interface NotesBeforeUnloadInput {
  readonly authSessionEnded: boolean;
  readonly canRead: boolean;
  readonly saving: boolean;
  readonly dirty: boolean;
}

export interface UseNotesNavigationGuardOptions {
  readonly canRead: boolean;
  readonly saving: boolean;
  readonly dirty: boolean;
}

export interface NotesNavigationGuardResult {
  readonly showConfirmDialog: boolean;
  readonly proceed: () => void;
  readonly reset: () => void;
  readonly runInternalNavigation: <T>(fn: () => T | Promise<T>) => Promise<T>;
}

export function decideNotesNavigationBlock(
  input: NotesNavigationBlockInput,
): NotesNavigationBlockDecision {
  if (input.authSessionEnded || !input.canRead) return "allow";
  if (input.nextIsNotesInternal) return "allow";
  if (input.saving) return "blockSilent";
  if (input.dirty) return "blockWithConfirm";
  return "allow";
}

export function shouldEnableNotesBeforeUnload(input: NotesBeforeUnloadInput): boolean {
  return !input.authSessionEnded && input.canRead && (input.saving || input.dirty);
}

export function useNotesNavigationGuard(
  options: UseNotesNavigationGuardOptions,
): NotesNavigationGuardResult {
  // 認証セッションの終了はマウント後に購読したイベントだけで判定する。
  // 以前のテストやログインが残したグローバル状態を引き継がない。
  const [authSessionEnded, setAuthSessionEnded] = useState(false);
  const internalNavigationDepthRef = useRef(0);

  useEffect(
    () =>
      subscribeAuthSessionEnded((event) => {
        if (event === "logout" || event === "reset" || event === "expired") {
          setAuthSessionEnded(true);
        }
      }),
    [],
  );

  const shouldBlock = useCallback(
    () =>
      decideNotesNavigationBlock({
        authSessionEnded,
        canRead: options.canRead,
        nextIsNotesInternal: internalNavigationDepthRef.current > 0,
        saving: options.saving,
        dirty: options.dirty,
      }) !== "allow",
    [authSessionEnded, options.canRead, options.dirty, options.saving],
  );

  const beforeUnloadEnabled = useCallback(
    () =>
      shouldEnableNotesBeforeUnload({
        authSessionEnded,
        canRead: options.canRead,
        saving: options.saving,
        dirty: options.dirty,
      }),
    [authSessionEnded, options.canRead, options.dirty, options.saving],
  );

  const blocker = useBlocker({
    shouldBlockFn: shouldBlock,
    enableBeforeUnload: beforeUnloadEnabled,
    withResolver: true,
  });

  useEffect(() => {
    if (blocker.status !== "blocked") return;
    if (authSessionEnded || !options.canRead) {
      blocker.proceed();
      return;
    }
    if (options.saving) {
      blocker.reset();
    }
  }, [authSessionEnded, blocker, options.canRead, options.saving]);

  const runInternalNavigation = useCallback(async <T>(fn: () => T | Promise<T>): Promise<T> => {
    internalNavigationDepthRef.current += 1;
    try {
      return await fn();
    } finally {
      internalNavigationDepthRef.current -= 1;
    }
  }, []);

  const showConfirmDialog =
    blocker.status === "blocked" &&
    !authSessionEnded &&
    options.canRead &&
    !options.saving &&
    options.dirty;

  return {
    showConfirmDialog,
    proceed: () => blocker.proceed?.(),
    reset: () => blocker.reset?.(),
    runInternalNavigation,
  };
}
