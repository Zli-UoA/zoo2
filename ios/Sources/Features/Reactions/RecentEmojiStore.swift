import Foundation
import Observation

@Observable @MainActor
final class RecentEmojiStore {
    private(set) var values: [String]
    private let defaults: UserDefaults?
    private let key: String
    static let limit = 16

    init(server: String, userID: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        key = "recent-emojis." + Data(scope.utf8).base64EncodedString()
        values = Self.unique(defaults?.stringArray(forKey: key) ?? [])
    }

    func record(_ emoji: String) {
        values = Self.unique([emoji] + values)
        defaults?.set(values, forKey: key)
    }

    func choices(fallback: [String], canonical: (String) -> String) -> [String] {
        Array(Self.unique((values + fallback).map(canonical)).prefix(6))
    }

    private static func unique(_ values: [String]) -> [String] {
        var seen: Set<String> = []
        return Array(values.filter { !$0.isEmpty && $0.utf8.count <= 256 && !$0.hasPrefix("apub:") && seen.insert($0).inserted }
            .prefix(limit))
    }
}


/// 取得済みのスタンプ一覧と ETag を端末に保存し、起動直後でも一覧を表示できるようにする。
/// 接続先とユーザーごとに分け、保存・読み出しの失敗は無視してメモリだけで動作を続ける。
struct EmojiCatalogSnapshot: Codable, Sendable {
    var emojis: [WorkspaceEmoji]
    var etag: String?
    var checkedAt: Date
}

struct EmojiCatalogStore {
    private let defaults: UserDefaults?
    private let key: String
    /// 大きすぎる一覧は UserDefaults に置かない。
    private static let maxBytes = 1_000_000

    init(server: String, userID: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        key = "emoji-catalog.v1." + Data(scope.utf8).base64EncodedString()
    }

    func load() -> EmojiCatalogSnapshot? {
        defaults?.data(forKey: key).flatMap { try? JSONDecoder().decode(EmojiCatalogSnapshot.self, from: $0) }
    }

    /// ログアウトで、保存した一覧を消す。
    func remove() { defaults?.removeObject(forKey: key) }

    func save(_ snapshot: EmojiCatalogSnapshot) {
        guard let data = try? JSONEncoder().encode(snapshot), data.count <= Self.maxBytes else { return }
        defaults?.set(data, forKey: key)
    }
}

/// `If-None-Match` で変更がなければ `nil`（304）を返す取得結果。
struct EmojiCatalogResponse: Sendable {
    let emojis: [WorkspaceEmoji]
    let etag: String?
}
