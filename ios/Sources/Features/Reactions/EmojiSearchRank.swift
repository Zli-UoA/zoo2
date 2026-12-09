import Foundation

/// 絵文字・スタンプの検索結果を、名前の完全一致 → 前方一致 → 部分一致、続けてキーワードで
/// 同じ3段階の順に並べる（Web の `rankStandardEmojis` / Android の `rankEmojiChoices` と同じ順）。
enum EmojiSearchRank {
    static func normalize(_ value: String) -> String {
        value.precomposedStringWithCompatibilityMapping.lowercased()
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":")))
    }

    /// 小さいほど上位。0〜2 は名前、3〜5 はキーワード。一致しなければ `nil`。
    static func rank(names: [String], keywords: [String], query: String) -> Int? {
        let needle = normalize(query)
        guard !needle.isEmpty else { return 0 }
        let names = names.map(normalize)
        if names.contains(needle) { return 0 }
        if names.contains(where: { $0.hasPrefix(needle) }) { return 1 }
        if names.contains(where: { $0.contains(needle) }) { return 2 }
        let keywords = keywords.map(normalize)
        if keywords.contains(needle) { return 3 }
        if keywords.contains(where: { $0.hasPrefix(needle) }) { return 4 }
        if keywords.contains(where: { $0.contains(needle) }) { return 5 }
        return nil
    }

    /// 一致しないものを除き、段階 → 名前の短さ → 元の並びの順に返す。検索語が空なら元の並びのまま。
    static func filtered<T>(
        _ items: [T], query: String, names: (T) -> [String], keywords: (T) -> [String] = { _ in [] }
    ) -> [T] {
        guard !normalize(query).isEmpty else { return items }
        return items.enumerated().compactMap { index, item -> (Int, Int, Int, T)? in
            guard let rank = rank(names: names(item), keywords: keywords(item), query: query) else { return nil }
            return (rank, names(item).first?.count ?? 0, index, item)
        }
        .sorted { ($0.0, $0.1, $0.2) < ($1.0, $1.1, $1.2) }
        .map(\.3)
    }
}
