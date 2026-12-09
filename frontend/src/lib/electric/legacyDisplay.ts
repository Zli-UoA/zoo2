import type { MessageDisplayData } from "./types";

type RowWithDisplay = { id: string; display_data?: MessageDisplayData };

/**
 * `display_data` を持たない保存済みの旧キャッシュ行があるか。
 *
 * 添付・リアクションの別 Shape は、この旧行を表示するときだけ購読する。送信直後の
 * 楽観行 (サーバーで確定していない行) も `display_data` を持たないが、これは旧行ではない
 * ので、`base` (サーバー確定済みの状態) にある行だけを数える。
 */
export function hasLegacyDisplayRows(
  base: { get(key: string | number): RowWithDisplay | undefined },
  rows: readonly RowWithDisplay[],
): boolean {
  return rows.some((row) => {
    if (row.display_data) return false;
    const confirmed = base.get(row.id);
    return !!confirmed && !confirmed.display_data;
  });
}
