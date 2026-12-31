import Foundation

@MainActor
public struct ChatForwarding {
    public enum Action {
        case forward(messageID: String, to: String, comment: String)
    }

    private let active: Bool
    private let user: Person
    private let serverURL: String
    private let joined: (String) -> Bool
    private let encrypted: (Channel) -> Bool

    public init(active: Bool, user: Person, serverURL: String,
                joined: @escaping (String) -> Bool, encrypted: @escaping (Channel) -> Bool) {
        self.active = active
        self.user = user
        self.serverURL = serverURL
        self.joined = joined
        self.encrypted = encrypted
    }

    public func canForward(to channel: Channel) -> Bool {
        active && channel.canReceiveForward(by: user, joined: joined(channel.id)) && !encrypted(channel)
    }

    public func canForward(from access: ChatAccess) -> Bool {
        active && access.active && access.userID == user.id && !access.blocked && !access.showingCachedMessages
            && access.channel.deleted_at == nil && access.channel.encrypted != true
            && !access.channel.channel_name.hasPrefix("edm:") && !encrypted(access.channel)
    }

    public func url(for row: (some ChatRow)?, in access: ChatAccess) -> URL? {
        guard canForward(from: access), let row, row.channel_id == access.channel.id,
              row.deleted_at == nil, row.chatEncryption == .plaintext else { return nil }
        return MessageLink.url(serverURL: serverURL, channelID: row.channel_id, messageID: row.id, threadID: row.parent_id)
    }

    /// 候補を表示してから送信するまでの間に、元投稿や転送先の参加状態が変わることがある。
    public func send<Row: ChatRow, Result>(action: Action, in access: ChatAccess, message: (String) -> Row?,
                                           channels: [Channel], deliver: @MainActor (String, String) async throws -> Result) async throws -> Result {
        switch action {
        case .forward(let id, let destination, let comment):
            guard let row = message(id), row.id == id, let url = url(for: row, in: access),
                  let target = channels.first(where: { $0.id == destination }), canForward(to: target)
            else { throw ZooError.invalidConfiguration }
            let content = MessageLink.forwardContent(url: url, comment: comment)
            guard ChatTimeline<Row>.validContent(content) else { throw ZooError.invalidConfiguration }
            return try await deliver(target.id, content)
        }
    }
}
