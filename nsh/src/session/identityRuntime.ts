import { trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { displayNameOf } from "../types";
import type { Message, User } from "../types";
import type { Signal } from "nsh";

export interface IdentityRuntimeDeps {
  auth: Signal<StoredAuth | null>;
  me: Signal<User | null>;
  users: Signal<Record<string, User>>;
}

export interface IdentityRuntime {
  authorNameOf: (message: Message) => string;
  authorAvatarOf: (message: Message) => string | null;
  authorIsBotOf: (message: Message) => boolean;
  apiOrigin: () => string | null;
}

export function createIdentityRuntime(deps: IdentityRuntimeDeps): IdentityRuntime {
  const {
    auth,
    me,
    users,
  } = deps;



  function authorNameOf(message: Message): string {
    const embedded = message.display_data.author;
    if (embedded && embedded.id === message.user_id) {
      const name = embedded.display_name?.trim() || embedded.user_name?.trim();
      if (name) return name;
    }
    const user = users()[message.user_id];
    if (user) return displayNameOf(user);
    const currentMe = me();
    if (currentMe && currentMe.id === message.user_id) return displayNameOf(currentMe);
    return message.user_id.slice(0, 8);
  }

  function authorAvatarOf(message: Message): string | null {
    const embedded = message.display_data.author;
    if (embedded && embedded.id === message.user_id && embedded.avatar_url) {
      return embedded.avatar_url;
    }
    return users()[message.user_id]?.avatar_url ?? null;
  }

  function authorIsBotOf(message: Message): boolean {
    if (message.display_data.author?.is_bot) return true;
    return users()[message.user_id]?.is_bot ?? false;
  }

  function apiOrigin(): string | null {
    const current = auth();
    if (!current) return null;
    try {
      return new URL(trimBaseUrl(current.apiBaseUrl)).origin;
    } catch {
      return null;
    }
  }

  return {
    authorNameOf,
    authorAvatarOf,
    authorIsBotOf,
    apiOrigin,
  };
}
