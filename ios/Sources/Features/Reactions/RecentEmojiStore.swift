import CryptoKit
import Foundation
import Observation

@Observable @MainActor
final class RecentEmojiStore {
    private(set) var values: [String]
    /// 絵文字ごとの使用回数（「よく使う絵文字」用）。
    private(set) var usage: [String: Int]
    private let defaults: UserDefaults?
    private let key: String
    private let usageKey: String
    static let limit = 16
    /// 回数を保存する絵文字の上限。超えたら回数の少ないものから捨てる（Web・Android と同じ）。
    static let trackedLimit = 200

    init(server: String, userID: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        key = "recent-emojis." + Data(scope.utf8).base64EncodedString()
        usageKey = "emoji-usage." + Data(scope.utf8).base64EncodedString()
        values = Self.unique(defaults?.stringArray(forKey: key) ?? [])
        usage = Self.cleanUsage(defaults?.dictionary(forKey: usageKey) ?? [:])
    }

    func record(_ emoji: String) {
        values = Self.unique([emoji] + values)
        defaults?.set(values, forKey: key)
        guard Self.isStorable(emoji) else { return }
        usage[emoji, default: 0] += 1
        if usage.count > Self.trackedLimit {
            // 今回使った絵文字は残し、回数の少ないものから捨てる。
            let drop = usage.filter { $0.key != emoji }.sorted { ($0.value, $1.key) < ($1.value, $0.key) }
                .prefix(usage.count - Self.trackedLimit)
            for entry in drop { usage[entry.key] = nil }
        }
        defaults?.set(usage, forKey: usageKey)
    }

    /// 使用回数の多い順。同数なら最近使った方を先にする。2回以上使ったものだけを対象にする。
    func frequent() -> [String] {
        usage.filter { $0.value >= 2 }.keys.sorted { a, b in
            if usage[a]! != usage[b]! { return usage[a]! > usage[b]! }
            let ra = values.firstIndex(of: a) ?? Int.max, rb = values.firstIndex(of: b) ?? Int.max
            return ra != rb ? ra < rb : a < b
        }
    }

    func choices(fallback: [String], canonical: (String) -> String) -> [String] {
        Array(Self.unique((values + fallback).map(canonical)).prefix(6))
    }

    private static func isStorable(_ emoji: String) -> Bool {
        !emoji.isEmpty && emoji.utf8.count <= 256 && !emoji.hasPrefix("apub:")
    }

    private static func cleanUsage(_ raw: [String: Any]) -> [String: Int] {
        raw.reduce(into: [:]) { result, entry in
            if isStorable(entry.key), let count = entry.value as? Int, count > 0 { result[entry.key] = count }
        }
    }

    private static func unique(_ values: [String]) -> [String] {
        var seen: Set<String> = []
        return Array(values.filter { !$0.isEmpty && $0.utf8.count <= 256 && !$0.hasPrefix("apub:") && seen.insert($0).inserted }
            .prefix(limit))
    }
}


/// 取得済みのスタンプ一覧と ETag を端末に保存し、起動直後でも一覧を表示できるようにする。
/// 接続先とユーザーごとのファイルに、一覧・ETag・確認時刻をまとめて置き換える（大きな一覧も保存できる）。
/// 保存・読み出しの失敗は無視してメモリだけで動作を続ける。
struct EmojiCatalogSnapshot: Codable, Sendable {
    var emojis: [WorkspaceEmoji]
    var etag: String?
    var checkedAt: Date
}

struct EmojiCatalogStore {
    private let file: URL

    init(server: String, userID: String, directory: URL? = nil) {
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        let name = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        let base = directory ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("emoji-catalog", isDirectory: true)
        file = base.appendingPathComponent(name + ".json")
    }

    func load() -> EmojiCatalogSnapshot? {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(EmojiCatalogSnapshot.self, from: $0) }
    }

    func save(_ snapshot: EmojiCatalogSnapshot) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: .atomic)
    }

    /// ログアウトで、保存した一覧を消す。
    func remove() { try? FileManager.default.removeItem(at: file) }
}

/// `If-None-Match` で変更がなければ `nil`（304）を返す取得結果。
struct EmojiCatalogResponse: Sendable {
    let emojis: [WorkspaceEmoji]
    let etag: String?
}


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
