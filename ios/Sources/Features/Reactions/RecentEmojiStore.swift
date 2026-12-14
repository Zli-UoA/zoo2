import CryptoKit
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
