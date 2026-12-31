import Foundation

public struct ShortcutRecipient: Identifiable, Hashable, Sendable {
    public let id: String
    public let personID: String
    public let name: String
    public let username: String
    /// 名簿どうしで表示名が食い違うときの、もう一方の名前。名前での検索にだけ使い、宛先は人物ごとに 1 件のまま保つ。
    public var aliases: [String] = []

    public init(id: String, personID: String, name: String, username: String, aliases: [String] = []) {
        self.id = id
        self.personID = personID
        self.name = name
        self.username = username
        self.aliases = aliases
    }

    public func matches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && ([name, username] + aliases).contains {
            $0.range(of: query, options: [.caseInsensitive, .widthInsensitive], locale: .current) != nil
        }
    }

    public func exactlyMatches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && ([name, username] + aliases).contains {
            $0.compare(query, options: [.caseInsensitive, .widthInsensitive], locale: .current) == .orderedSame
        }
    }
}

@MainActor
public protocol ShortcutHost {
    associatedtype SentMessage
    var channelRevocationGenerations: [String: UUID] { get }
    var busyCalling: Bool { get }
    func check() throws
    func resolve(_ recipient: ShortcutRecipient) async throws -> Person
    func directMessage(to person: Person) async throws -> Channel
    func isChannelAccessCurrent(_ id: String, since: [String: UUID]) -> Bool
    func openChannel(_ channel: Channel)
    func post(_ content: String, channel: Channel) async throws -> SentMessage
    func beginDraft(_ content: String) throws
    func draftText(in channel: Channel) -> String
    func writeDraft(_ content: String, in channel: Channel) async throws
    func startCall(_ channel: Channel, requiresLiveActivity: Bool) async throws
}

@MainActor
public struct ShortcutFlow<Host: ShortcutHost> {
    private let host: Host

    public init(host: Host) { self.host = host }

    /// どちらが新しいか分からないため上書きせず、名前が食い違う行は両方を候補に残す（一意と断定せず選択を求める）。
    public nonisolated static func mergedCandidates(directory: [Person], shared: [Person]) -> (people: [Person], aliases: [String: [String]]) {
        var merged = directory
        var aliases: [String: [String]] = [:]
        let known = Dictionary(directory.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for person in shared {
            guard let other = known[person.id] else { merged.append(person); continue }
            // 人物 ID は 1 件に保ち、食い違う名前は検索用の別名にだけ残す。
            if other.name != person.name { aliases[person.id, default: []].append(person.name) }
            if other.user_name != person.user_name { aliases[person.id, default: []].append(person.user_name) }
        }
        return (merged, aliases)
    }

    public nonisolated static func validateMessage(_ content: String) throws {
        guard !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, content.unicodeScalars.count <= 40_000 else {
            throw ZooError.auth("メッセージは1文字以上、40,000文字以内で入力してください。")
        }
    }

    @discardableResult
    public func send(_ content: String, to recipient: ShortcutRecipient) async throws -> Host.SentMessage {
        try Self.validateMessage(content)
        let generations = host.channelRevocationGenerations
        let person = try await host.resolve(recipient)
        let channel = try await host.directMessage(to: person)
        guard host.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        guard channel.canPost else { throw ZooError.auth("暗号化された会話にはSiriから送信できません。") }
        let message = try await host.post(content, channel: channel)
        // サーバーで成立した送信を失敗に変えず、ログアウト後の画面遷移だけを抑止する。
        if !Task.isCancelled, host.isChannelAccessCurrent(channel.id, since: generations) { host.openChannel(channel) }
        return message
    }

    public func draft(_ content: String, to recipient: ShortcutRecipient?) async throws {
        try host.check()
        guard content.unicodeScalars.count <= 40_000 else {
            throw ZooError.auth("メッセージは40,000文字以内で入力してください。")
        }
        guard let recipient else {
            try host.beginDraft(content)
            return
        }
        let generations = host.channelRevocationGenerations
        let channel = try await host.directMessage(to: host.resolve(recipient))
        guard host.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        guard channel.canPost else { throw ZooError.auth("この会話には下書きを作成できません。") }
        let existing = host.draftText(in: channel)
        guard content.isEmpty || existing.isEmpty || existing == content else {
            throw ZooError.auth("入力中の下書きがあります。Zooで内容を確認してください。")
        }
        if !content.isEmpty { try await host.writeDraft(content, in: channel) }
        host.openChannel(channel)
    }

    public func call(_ recipient: ShortcutRecipient, requiresLiveActivity: Bool = false) async throws {
        try host.check()
        guard !host.busyCalling else {
            throw ZooError.auth("別の通話や着信を終了してから、もう一度お試しください。")
        }
        let generations = host.channelRevocationGenerations
        let channel = try await host.directMessage(to: host.resolve(recipient))
        guard host.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        host.openChannel(channel)
        try await host.startCall(channel, requiresLiveActivity: requiresLiveActivity)
        try host.check()
    }
}
