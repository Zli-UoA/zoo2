import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { kitchenLabel, type KitchenCatalog } from "../../../lib/emoji/kitchen";
import { useWorkspaceEmojis } from "../../../lib/emoji/workspace";
import { ReactionEmoji } from "./ReactionEmoji";

/**
 * 現在のワークスペースで送れる値だけに絞り、先頭から `limit` 件を返す。
 * ワークスペース外のカスタム絵文字は送信できないので、現在のカタログで解決できるものだけを残す。
 */
export function useAvailableReactions(values: string[], limit: number): string[] {
  const { emojis } = useWorkspaceEmojis();
  return useMemo(
    () =>
      values
        .filter((value) => {
          // アカウントのショートコードは MfmAccounts 側で解決するのでカタログ照合しない。
          if (value.startsWith(":@")) return true;
          if (!value.startsWith(":")) return true;
          const name = value.slice(1, -1);
          return emojis.some((emoji) => emoji.name === name || emoji.aliases?.includes(name));
        })
        .slice(0, limit),
    [values, emojis, limit],
  );
}

/** クイックリアクションに出す最近使った絵文字。`label` を渡すと「よく使う絵文字」などにも使える。 */
export function RecentReactions({
  values,
  catalog,
  onSelect,
  label,
  limit = 6,
}: {
  values: string[];
  catalog: KitchenCatalog | null;
  onSelect: (value: string) => void;
  /** 見出し。省略すると「最近使った絵文字」。 */
  label?: string;
  limit?: number;
}) {
  const { t } = useTranslation();
  const available = useAvailableReactions(values, limit);

  if (available.length === 0) return null;
  const heading = label ?? t("reactions.recent");
  return (
    <div role="group" aria-label={heading}>
      <p className="mb-2 text-xs text-muted-foreground">{heading}</p>
      <div className="flex flex-wrap gap-1">
        {available.map((emoji) => (
          <button
            key={emoji}
            type="button"
            aria-label={kitchenLabel(emoji)}
            className="flex size-11 items-center justify-center rounded-lg outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => onSelect(emoji)}
          >
            <ReactionEmoji emoji={emoji} catalog={catalog} size={26} />
          </button>
        ))}
      </div>
    </div>
  );
}
