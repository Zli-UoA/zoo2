import Foundation
import Observation

public enum ChatRowEncryption { case plaintext, legacy, encrypted }

/// 表示する操作と、その操作を実行する直前の判定に同じ条件を使う。
public struct ChatAccess {
    public let channel: Channel
    public let userID: String
    public let active: Bool
    public let blocked: Bool
    public let showingCachedMessages: Bool
    public let joined: Bool
    public let encryptionReady: Bool

    public var locked: Bool { channel.requiresUnlock(encryptionReady: encryptionReady) }

    public var isPublicPreview: Bool {
        !channel.is_dm && !channel.is_private && channel.archive_at == nil && !joined
    }
    public var canMarkRead: Bool { active && !blocked && !isPublicPreview }
    public var canPost: Bool {
        canMarkRead && !showingCachedMessages && channel.allowsPosting(encryptionReady: encryptionReady)
    }
    public var canCall: Bool { canMarkRead && channel.canCall }

    public func canDelete(_ row: some ChatRow) -> Bool {
        canPost && row.channel_id == channel.id && row.user_id == userID && row.deleted_at == nil
    }

    public func canEdit(_ row: some ChatRow) -> Bool {
        canDelete(row) && row.chatEncryption == (channel.encrypted == true ? .encrypted : .plaintext)
    }
}

@Observable @MainActor
public final class ChatSession<Row: ChatRow, File: ChatFile> {
    public enum Action {
        case update(Channel)
        case cached(Bool)
        case retry
        case revoke
        case shutdown
    }

    public enum Write {
        case post(parentID: String?)
        case edit(Row, String)
        case delete(Row)
    }

    public enum Request {
        case post(ChatComposer<File>.Post, encrypted: Bool)
        case edit(Row, String, encrypted: Bool)
        case delete(Row)
    }

    public let timeline: ChatTimeline<Row>
    public let composer: ChatComposer<File>
    public private(set) var channel: Channel
    public private(set) var active = true
    public private(set) var blocked = false
    public private(set) var showingCachedMessages = false
    public private(set) var generation = UUID()
    private let userID: String

    public init(channel: Channel, userID: String, limit: Int, nextID: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        self.channel = channel
        self.userID = userID
        timeline = ChatTimeline(channelID: channel.id, userID: userID)
        composer = ChatComposer(limit: limit, nextID: nextID)
    }

    public func access(joined: Bool, encryptionReady: Bool) -> ChatAccess {
        ChatAccess(channel: channel, userID: userID, active: active, blocked: blocked,
                   showingCachedMessages: showingCachedMessages, joined: joined, encryptionReady: encryptionReady)
    }

    /// 暗号化切り替えと再認可では本文だけ残す。退出とログアウトでは会話を再利用しない。
    public func send(action: Action) {
        guard active else { return }
        var clearRows = true
        switch action {
        case .update(let next):
            guard next.id == channel.id, next != channel else { return }
            let changed = (next.encrypted == true) != (channel.encrypted == true)
            channel = next
            guard changed else { return }
            clearRows = next.encrypted == true
        case .cached(let cached):
            showingCachedMessages = cached
            return
        case .retry:
            blocked = false
            return
        case .revoke: blocked = true
        case .shutdown: active = false
        }
        generation = UUID()
        composer.send(action: .reset(keepText: active))
        timeline.invalidate()
        if clearRows { timeline.send(action: .clear(keepingWrites: false)) }
    }

    /// 暗号化した本文は書き込み応答から表示せず、次の購読結果で復号して表示する。
    @discardableResult
    public func send(action: Write, joined: Bool, encryptionReady: Bool,
                     describe: (Error) -> String = { $0.localizedDescription }, expired: () -> Void,
                     prepare: (inout [String: Row]) -> Void = { _ in },
                     perform: @MainActor (Request) async throws -> Row?) async -> String? {
        let access = access(joined: joined, encryptionReady: encryptionReady)
        let encrypted = channel.encrypted == true
        switch action {
        case .post(let parentID):
            let epoch = generation
            return await composer.submit(parentID: parentID, canPost: access.canPost, describe: describe, expired: expired) { post in
                let row = try await perform(.post(post, encrypted: encrypted))
                guard epoch == self.generation, !Task.isCancelled else { return nil }
                if encrypted { return post.id }
                guard let row else { throw ZooError.invalidResponse }
                self.timeline.send(action: .posted(row), prepare: prepare)
                return row.id
            }
        case .edit(let row, let text):
            let updated = await timeline.mutate(.edit(row, text), canPost: access.canEdit(row), expired: expired, prepare: prepare) {
                let response = try await perform(.edit(row, text, encrypted: encrypted))
                return encrypted ? nil : response
            }
            return updated ? row.id : nil
        case .delete(let row):
            let deleted = await timeline.mutate(.delete(row), canPost: access.canDelete(row), expired: expired) {
                try await perform(.delete(row))
            }
            return deleted ? row.id : nil
        }
    }
}
