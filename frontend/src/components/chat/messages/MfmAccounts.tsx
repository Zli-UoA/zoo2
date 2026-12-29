import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { AuthZAccount } from "../../../lib/emoji/accounts";
import { useMentionUserNames } from "../../../lib/e2ee/messageDecryption";
import { Avatar, AvatarFallback, AvatarImage } from "../../ui/avatar";

export type MfmAccount = AuthZAccount;
const AccountsContext = createContext<ReadonlyMap<string, MfmAccount>>(new Map());

/** Reuse the shell's live directory; each message does not fetch a user list. */
export function MfmAccountsProvider({
  accounts,
  children,
}: {
  accounts: readonly MfmAccount[];
  children: ReactNode;
}) {
  const byName = useMemo(
    () => new Map(accounts.map((account) => [account.username, account])),
    [accounts],
  );
  return <AccountsContext.Provider value={byName}>{children}</AccountsContext.Provider>;
}

export function useMfmAccounts() {
  return useContext(AccountsContext);
}

// 句点で終わる候補があるときだけ、共有のユーザー一覧ごとに一度だけ名前を引けるようにする。
const dottedNames = new WeakMap<ReadonlyMap<string, string>, ReadonlySet<string>>();

export function useMentionNameLookup(allowed?: ReadonlySet<string>) {
  const accounts = useMfmAccounts();
  const users = useMentionUserNames();
  return (name: string) => {
    if (allowed?.has(name)) return true;
    if (!users.size) return accounts.has(name);
    let names = dottedNames.get(users);
    if (!names) {
      names = new Set(Array.from(users.values()).filter((value) => value.endsWith(".")));
      dottedNames.set(users, names);
    }
    return names.has(name);
  };
}

export function AccountGlyph({
  name,
  mention = false,
  warm = false,
}: {
  name: string;
  mention?: boolean;
  warm?: boolean;
}) {
  const prefix = warm ? "@@" : "@";
  const account = useMfmAccounts().get(name);
  if (!account || ["channel", "here"].includes(name.toLowerCase()))
    return <>{mention ? `${prefix}${name}` : `:@${name}:`}</>;
  const label = account.display_name || account.username;
  const url = account.avatar_url;
  const safeUrl = url && (/^https?:\/\//i.test(url) || /^\/(?!\/)/.test(url)) ? url : undefined;
  return (
    <span
      className="inline-flex max-w-full items-baseline gap-0.5 align-baseline [&_[data-slot=avatar]]:after:border-0"
      title={`${prefix}${account.username}`}
    >
      {mention ? (
        <span className="sr-only">
          {prefix}
          {account.username}
        </span>
      ) : null}
      <span
        role="img"
        aria-label={mention ? undefined : `:@${name}:`}
        aria-hidden={mention || undefined}
        className="inline-flex self-center"
      >
        <Avatar className="inline-flex size-[1.15em] align-middle">
          <AvatarImage src={safeUrl} alt="" />
          <AvatarFallback className="text-micro">{Array.from(label)[0] ?? "?"}</AvatarFallback>
        </Avatar>
      </span>
      {mention ? (
        <span className="wrap-anywhere">
          {warm ? <span aria-hidden>@@</span> : null}
          {label}
        </span>
      ) : null}
    </span>
  );
}
