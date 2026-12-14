import type { MessageDisplayData } from "./types";

type RowWithDisplay = { id: string; display_data?: MessageDisplayData };

/**
 * `display_data` を持たない保存済みの旧キャッシュ行があるか。
 *
 * 添付・リアクションの別 Shape は、この旧行を表示するときだけ購読する。送信直後の
 * 楽観行も `display_data` を持たないが、旧行ではない。区別は次のとおり。
 *
 * - `base` (サーバー確定済み) にある行: `display_data` が無ければ旧行。
 * - `base` に無く、コレクションにある行: 未確定の楽観行。旧行ではない。
 * - どちらにも無い行: IndexedDB の控えから復元して表示している行。旧行として扱う。
 */
export function hasLegacyDisplayRows(
  collection: {
    get(key: string | number): RowWithDisplay | undefined;
    base: { get(key: string | number): RowWithDisplay | undefined };
  },
  rows: readonly RowWithDisplay[],
): boolean {
  return rows.some((row) => {
    if (row.display_data) return false;
    const confirmed = collection.base.get(row.id);
    if (confirmed) return !confirmed.display_data;
    return !collection.get(row.id);
  });
}
