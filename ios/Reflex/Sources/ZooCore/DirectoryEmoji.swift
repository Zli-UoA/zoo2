import Foundation
import Observation

public struct WorkspaceEmoji: Codable, Identifiable, Hashable, Sendable {
    public let name: String
    public var url: String
    public let category: String
    public let aliases: [String]

    public var id: String { name }
    public var imageURL: URL? { DisplayEmoji.assetURL(url) }

    public func resolved(relativeTo server: String) -> Self {
        var result = self
        if let absolute = DisplayEmoji.assetURL(url, relativeTo: server) {
            result.url = absolute.absoluteString
        }
        return result
    }

    public init(name: String, url: String, category: String, aliases: [String]) {
        self.name = name
        self.url = url
        self.category = category
        self.aliases = aliases
    }
}

public struct EmojiAccount: Codable, Identifiable, Hashable, Sendable {
    public let username: String
    public let display_name: String
    public var avatar_url: String?

    public var id: String { username }
    public var avatarURL: URL? { DisplayEmoji.assetURL(avatar_url) }

    public func resolved(relativeTo server: String) -> Self {
        var result = self
        result.avatar_url = DisplayEmoji.assetURL(avatar_url, relativeTo: server)?.absoluteString
        return result
    }

    public init(username: String, display_name: String, avatar_url: String? = nil) {
        self.username = username
        self.display_name = display_name
        self.avatar_url = avatar_url
    }
}

public struct EmojiCatalogSnapshot: Codable, Sendable {
    public var emojis: [WorkspaceEmoji]
    public var etag: String?
    public var checkedAt: Date

    public init(emojis: [WorkspaceEmoji], etag: String? = nil, checkedAt: Date) {
        self.emojis = emojis
        self.etag = etag
        self.checkedAt = checkedAt
    }
}

/// `If-None-Match` で変更がなければ `nil`（304）を返す取得結果。
public struct EmojiCatalogResponse: Sendable {
    public let emojis: [WorkspaceEmoji]
    public let etag: String?

    public init(emojis: [WorkspaceEmoji], etag: String?) {
        self.emojis = emojis
        self.etag = etag
    }
}

@MainActor
public protocol EmojiCatalogClient: Sendable {
    var serverURL: String { get }
    /// 一覧が `etag` から変わっていなければ `nil`（304）。
    func emojiCatalog(ifNoneMatch etag: String?) async throws -> EmojiCatalogResponse?
    func emojiAccounts() async throws -> [EmojiAccount]
}

public protocol EmojiCatalogStorage {
    func load() -> EmojiCatalogSnapshot?
    func save(_ snapshot: EmojiCatalogSnapshot)
    func remove()
}

@MainActor @Observable
public final class EmojiCatalog {
    public enum Action {
        case load(force: Bool = false)
        case loadAccounts
        case loadKitchen(Set<String>)
    }

    private let client: any EmojiCatalogClient
    private let storage: (any EmojiCatalogStorage)?
    private let kitchenImage: @MainActor (String) async -> URL?
    private let now: () -> Date
    private var active = true
    @ObservationIgnored public var onExpiredSession: (() -> Void)?
    public private(set) var emojis: [WorkspaceEmoji] = []
    public private(set) var emojiError: String?
    private var emojisByKey: [String: WorkspaceEmoji] = [:]
    private var kitchenImages: [String: URL] = [:]
    private var emojiGeneration = UUID()
    public private(set) var emojiAccounts: [EmojiAccount] = []
    public private(set) var emojiAccountError: String?
    private var accountsByName: [String: EmojiAccount] = [:]
    private var accountGeneration = UUID()

    public init(client: any EmojiCatalogClient, storage: (any EmojiCatalogStorage)? = nil,
                now: @escaping () -> Date = Date.init, kitchenImage: @escaping @MainActor (String) async -> URL?) {
        self.client = client
        self.storage = storage
        self.now = now
        self.kitchenImage = kitchenImage
    }

    public func send(action: Action) async {
        switch action {
        case .load(let force): await loadEmojis(force: force)
        case .loadAccounts: await loadEmojiAccounts()
        case .loadKitchen(let codes): await loadKitchenEmojis(codes)
        }
    }

    private static let standard = [
        ("👍", "いいね"), ("❤️", "ハート"), ("🎉", "お祝い"), ("👏", "拍手"), ("🙌", "やった"),
        ("😂", "笑い"), ("🙏", "ありがとう"), ("👀", "見ています"), ("😊", "笑顔"), ("🔥", "炎"),
        ("💯", "満点"), ("✨", "きらきら"), ("🤔", "考え中"), ("🚀", "ロケット"), ("✅", "確認"),
    ]

    public func standard(matching query: String) -> [(String, String)] {
        var options = Self.standard.filter { query.isEmpty || $0.0 == query || $0.1.localizedCaseInsensitiveContains(query) }
        if options.isEmpty, query.count == 1, query.utf8.count <= 256,
           query.unicodeScalars.contains(where: { ($0.properties.isEmoji && !$0.isASCII) || $0.value == 0x20E3 }) {
            options.append((query, query))
        }
        return options
    }

    public func custom(matching query: String) -> [WorkspaceEmoji] {
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
        return emojis.filter { emoji in
            name.isEmpty || ([emoji.name, emoji.category] + emoji.aliases).contains { $0.localizedCaseInsensitiveContains(name) }
        }
    }

    public func accounts(matching query: String) -> [EmojiAccount] {
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":@"))
        return emojiAccounts.filter {
            name.isEmpty || $0.username.localizedCaseInsensitiveContains(name) || $0.display_name.localizedCaseInsensitiveContains(name)
        }
    }

    public func canonical(_ value: String) -> String {
        emoji(for: value).map { ":\($0.name):" } ?? ReactionEmoji.key(value)
    }

    /// カスタム絵文字はほぼ変わらないので、取得済みの一覧はこの間は再取得しない。端末にも保存し、
    /// 期限後・起動時は ETag で再検証する（304 なら一覧を保つ）。手動の再読み込みは `force` で期限を待たない。
    private static let emojiFreshness: TimeInterval = 24 * 60 * 60
    @ObservationIgnored private var emojisCheckedAt: Date?
    @ObservationIgnored private var emojiEtag: String?
    @ObservationIgnored private var emojisHydrated = false

    private func applyEmojis(_ catalog: [WorkspaceEmoji]) {
        var byKey: [String: WorkspaceEmoji] = [:]
        for emoji in catalog {
            for name in [emoji.name] + emoji.aliases {
                byKey[":\(name):"] = emoji
            }
        }
        emojisByKey = byKey
        emojis = catalog
    }

    /// ログアウトで、端末に保存した一覧を消す。
    public func forgetEmojiCatalog() { storage?.remove() }

    @ObservationIgnored private var emojiMisses: [String: String?] = [:]
    @ObservationIgnored private var emojiMissAt: Date?
    @ObservationIgnored private var emojiMissTask: Task<Void, Never>?

    /// 表示データにあるのに一覧にない名前は、追加された可能性があるので再検証する。一覧が未取得なら何もしない。
    /// 同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする。
    private func noteUnknownEmoji(_ name: String) {
        // 連合リアクション（`apub:`）はワークスペースの一覧にない。
        guard active, emojisCheckedAt != nil, emojiMissTask == nil, !name.hasPrefix("apub:"),
              emojisByKey[":\(name):"] == nil else { return }
        if let tried = emojiMisses[name], tried == emojiEtag { return }
        if let at = emojiMissAt, now().timeIntervalSince(at) < 300 { return }
        emojiMissAt = now()
        if emojiMisses.count > 512 { emojiMisses.removeAll() }
        let tried = emojiEtag
        emojiMisses[name] = tried
        emojiMissTask = Task { [weak self] in
            await self?.loadEmojis(force: true)
            // 失敗した再検証は確認済みにしない（5分後に同じ名前でやり直せる）。
            if self?.emojiError != nil, self?.emojiMisses[name] == tried { self?.emojiMisses[name] = nil }
            self?.emojiMissTask = nil
        }
    }

    private func loadEmojis(force: Bool = false) async {
        guard active else { return }
        if !emojisHydrated {
            emojisHydrated = true
            if emojisCheckedAt == nil, let saved = storage?.load() {
                applyEmojis(saved.emojis)
                emojiEtag = saved.etag
                emojisCheckedAt = saved.checkedAt
            }
        }
        if !force, emojiError == nil, let checked = emojisCheckedAt,
           now().timeIntervalSince(checked) < Self.emojiFreshness { return }
        let epoch = UUID()
        emojiGeneration = epoch
        do {
            let response = try await client.emojiCatalog(ifNoneMatch: emojiEtag)
            try Task.checkCancellation()
            guard active, emojiGeneration == epoch else { return }
            if let response {
                applyEmojis(response.emojis)
                emojiEtag = response.etag
            }
            emojisCheckedAt = now()
            emojiError = nil
            storage?.save(EmojiCatalogSnapshot(emojis: emojis, etag: emojiEtag, checkedAt: emojisCheckedAt ?? now()))
        } catch {
            guard active, emojiGeneration == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            else { emojiError = "ワークスペースのスタンプを読み込めませんでした。" }
        }
    }

    public func emoji(for key: String) -> WorkspaceEmoji? { emojisByKey[key] }

    private func loadKitchenEmojis(_ codes: Set<String>) async {
        for code in codes.sorted() {
            guard active, !Task.isCancelled else { return }
            guard kitchenImages[code] == nil, let reaction = ReactionEmoji.kitchenReaction(from: code),
                  let url = await kitchenImage(reaction) else { continue }
            guard active, !Task.isCancelled else { return }
            kitchenImages[code] = url
        }
    }

    public func knownCodes(_ candidates: [String], embedded: [String: DisplayEmoji]?) -> Set<String> {
        Set(candidates.filter { code in
            guard ReactionEmoji.kitchenReaction(from: code) == nil else { return false }
            if emoji(for: code) != nil || presentation(for: code, embedded: embedded) != nil { return true }
            guard code.hasPrefix(":@"), code.hasSuffix(":") else { return false }
            return emojiAccount(named: String(code.dropFirst(2).dropLast())) != nil
        })
    }

    public func presentation(for key: String, embedded: [String: DisplayEmoji]? = nil) -> (url: URL, label: String)? {
        guard key.hasPrefix(":"), key.hasSuffix(":"), key.count > 2 else { return nil }
        let name = String(key.dropFirst().dropLast())
        if name.hasPrefix("@") {
            guard let url = emojiAccount(named: String(name.dropFirst()))?.avatarURL else { return nil }
            return (url, key)
        }
        let custom = emoji(for: key)
        if custom == nil, embedded?[name] != nil { noteUnknownEmoji(name) }
        let spellings = [name] + (custom.map { [$0.name] + $0.aliases } ?? [])
        for spelling in spellings {
            if let url = embedded?[spelling]?.imageURL(relativeTo: client.serverURL) { return (url, key) }
        }
        if let url = custom?.imageURL { return (url, key) }
        guard let url = kitchenImages[key] else { return nil }
        return (url, ReactionEmoji.kitchenReaction(from: key).flatMap(ReactionEmoji.kitchenLabel) ?? key)
    }

    public func emojiAccount(named username: String) -> EmojiAccount? { accountsByName[username] }

    private func loadEmojiAccounts() async {
        guard active else { return }
        let epoch = UUID()
        accountGeneration = epoch
        do {
            let accounts = try await client.emojiAccounts()
            try Task.checkCancellation()
            guard active, accountGeneration == epoch else { return }
            accountsByName = Dictionary(accounts.map { ($0.username, $0) }, uniquingKeysWith: { first, _ in first })
            emojiAccounts = accounts
            emojiAccountError = nil
        } catch {
            guard active, accountGeneration == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            else { emojiAccountError = "アカウントのスタンプを読み込めませんでした。" }
        }
    }

    public func shutdown() {
        active = false
        emojiMissTask?.cancel()
        emojiMissTask = nil
        emojiMisses = [:]
        emojis = []
        emojisCheckedAt = nil
        emojiEtag = nil
        emojisByKey = [:]
        kitchenImages = [:]
        emojiError = nil
        emojiAccounts = []
        accountsByName = [:]
        emojiAccountError = nil
    }
}
