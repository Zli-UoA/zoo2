import ZooCore
import CryptoKit
import Foundation
import Observation

@Observable @MainActor
final class RecentEmojiStore {
    private let recent: ChatRecentEmoji
    var values: [String] { recent.values }
    private let defaults: UserDefaults?
    private let key: String
    static let limit = ChatRecentEmoji.limit

    init(server: String, userID: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        key = "recent-emojis." + Data(scope.utf8).base64EncodedString()
        recent = ChatRecentEmoji(defaults?.stringArray(forKey: key) ?? [])
    }

    func record(_ emoji: String) {
        recent.record(emoji)
        defaults?.set(values, forKey: key)
    }

    func choices(fallback: [String], canonical: (String) -> String) -> [String] {
        recent.choices(fallback: fallback, canonical: canonical)
    }
}


/// 取得済みのスタンプ一覧と ETag を端末に保存し、起動直後でも一覧を表示できるようにする。
/// 接続先とユーザーごとのファイルに、一覧・ETag・確認時刻をまとめて置き換える（大きな一覧も保存できる）。
/// 保存・読み出しの失敗は無視してメモリだけで動作を続ける。
typealias EmojiCatalogSnapshot = ZooCore.EmojiCatalogSnapshot
typealias EmojiCatalogResponse = ZooCore.EmojiCatalogResponse


struct EmojiCatalogStore: EmojiCatalogStorage {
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
