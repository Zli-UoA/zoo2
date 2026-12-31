import Foundation

public struct InboxReaction: Codable, Equatable, Sendable {
    public let user_id: String
    public let emoji: String

    public init(user_id: String, emoji: String) {
        self.user_id = user_id
        self.emoji = emoji
    }
}

public struct InboxContext: Codable, Equatable, Sendable {
    public struct Preview: Codable, Equatable, Sendable {
        public let content: String

        public init(content: String) {
            self.content = content
        }
    }
    public var message: Preview?
    public var reactions: [InboxReaction]
    public var content: String? { message?.content }

    public init(message: Preview? = nil, reactions: [InboxReaction]) {
        self.message = message
        self.reactions = reactions
    }
}

public struct ChannelNotice: Decodable, Equatable, Sendable {
    public struct Display: Decodable, Equatable, Sendable {
        public struct Actor: Decodable, Equatable, Sendable {
            public let display_name: String?
            public let user_name: String?
            public let avatar_url: String?

            public init(display_name: String?, user_name: String?, avatar_url: String?) {
                self.display_name = display_name
                self.user_name = user_name
                self.avatar_url = avatar_url
            }
        }
        public struct Place: Decodable, Equatable, Sendable {
            public let channel_name: String

            public init(channel_name: String) {
                self.channel_name = channel_name
            }
        }
        public let channel: Place?
        public let actor: Actor?
        public let message: InboxContext.Preview?
        public let reactions: [InboxReaction]?

        public init(channel: Place?, actor: Actor?, message: InboxContext.Preview?, reactions: [InboxReaction]?) {
            self.channel = channel
            self.actor = actor
            self.message = message
            self.reactions = reactions
        }
    }

    public let id: String
    public let user_id: String
    public let actor_id: String
    public let channel_id: String
    public let message_id: String?
    public let notification_type: String
    public let created_at: String
    public let is_read: Bool
    public let display: Display?

    enum CodingKeys: String, CodingKey {
        case id, user_id, actor_id, channel_id, message_id, notification_type, created_at, is_read, display_data
    }

    public init(id: String, user_id: String, actor_id: String, channel_id: String, message_id: String?,
                notification_type: String, created_at: String, is_read: Bool, display: Display?) {
        self.id = id
        self.user_id = user_id
        self.actor_id = actor_id
        self.channel_id = channel_id
        self.message_id = message_id
        self.notification_type = notification_type
        self.created_at = created_at
        self.is_read = is_read
        self.display = display
    }
}

extension ChannelNotice {
    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        user_id = try values.decode(String.self, forKey: .user_id)
        actor_id = try values.decode(String.self, forKey: .actor_id)
        channel_id = try values.decode(String.self, forKey: .channel_id)
        message_id = try values.decodeIfPresent(String.self, forKey: .message_id)
        notification_type = try values.decode(String.self, forKey: .notification_type)
        created_at = try values.decode(String.self, forKey: .created_at)
        switch try values.decode(JSONValue.self, forKey: .is_read) {
        case .bool(let value): is_read = value
        case .string("true"), .string("t"): is_read = true
        case .string("false"), .string("f"): is_read = false
        default: throw ZooError.invalidResponse
        }
        if let raw = try? values.decode(String.self, forKey: .display_data) {
            display = try? JSONDecoder().decode(Display.self, from: Data(raw.utf8))
        } else {
            display = try? values.decode(Display.self, forKey: .display_data)
        }
    }
}

public struct FederatedNotice: Codable, Sendable {
    public struct Avatar: Codable, Sendable {
        public let image_id: String?

        public init(image_id: String?) {
            self.image_id = image_id
        }
    }
    public struct Emoji: Codable, Sendable {
        public let image_id: String?
        public let name: String

        public init(image_id: String?, name: String) {
            self.image_id = image_id
            self.name = name
        }
    }
    public let id: String
    public let actor_id: String
    public let display_name: String
    public let avatar: Avatar?
    public let kind: String
    public let activity_id: String
    public let post_id: String?
    public let content: String?
    public let created_at: String
    public var is_read: Bool
    public var pending: Bool
    public let reaction: String?
    public var emoji: Emoji? = nil

    public var displayReaction: String? {
        if let emoji, let id = emoji.image_id, id.count == 64, id.allSatisfy(\.isHexDigit) {
            return "apub:\(id):\(emoji.name)"
        }
        return reaction ?? emoji?.name
    }

    public init(id: String, actor_id: String, display_name: String, avatar: Avatar?, kind: String,
                activity_id: String, post_id: String?, content: String?, created_at: String,
                is_read: Bool, pending: Bool, reaction: String?, emoji: Emoji? = nil) {
        self.id = id
        self.actor_id = actor_id
        self.display_name = display_name
        self.avatar = avatar
        self.kind = kind
        self.activity_id = activity_id
        self.post_id = post_id
        self.content = content
        self.created_at = created_at
        self.is_read = is_read
        self.pending = pending
        self.reaction = reaction
        self.emoji = emoji
    }
}

public struct FederatedNoticePage: Codable, Sendable {
    public let items: [FederatedNotice]
    public let unread_count: Int
    public let next_cursor: String?

    public init(items: [FederatedNotice], unread_count: Int, next_cursor: String?) {
        self.items = items
        self.unread_count = unread_count
        self.next_cursor = next_cursor
    }
}

public struct InboxEntry: Encodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let createdAt: Date
    public var unreadIDs: [String]
    public var isUnread: Bool { !unreadIDs.isEmpty }
    public var actorIDs: [String]
    public let actorName: String?
    public let avatarURL: URL?
    public let channelID: String?
    public let channelName: String?
    public let messageID: String?
    public let content: String?
    public let reaction: String?
    public let pendingFollow: Bool
    public let noticeID: String
    public let activityID: String?
    public let joinedContext: InboxContext?
}

public struct InboxFeed {
    public var entries: [InboxEntry]
    public var unreadCount: Int
    public var unreadByPost: [String: Set<String>] = [:]
    public var unreadByMessage: [String: [String: Set<String>]] = [:]

    public init(channels: [ChannelNotice], federated: [FederatedNotice], federatedUnread: Int, more: Bool,
         acknowledged: Set<String>, server: String) {
        var grouped: [String: InboxEntry] = [:]
        var mirrors: [String: (key: String, unreadIDs: Set<String>)] = [:]
        var unread = federatedUnread
        let sorted = channels.map { ($0, ZooDate.parse($0.created_at) ?? .distantPast) }
            .sorted { ($0.1, $0.0.id) > ($1.1, $1.0.id) }
        for (row, date) in sorted {
            let key: String
            if row.notification_type == "reaction", let message = row.message_id {
                key = "reaction:\(row.channel_id):\(message)"
            } else {
                key = "channel:\(row.id)"
            }
            let isUnread = !row.is_read && !acknowledged.contains(row.id)
            let unreadIDs = isUnread ? [row.id] : []
            if isUnread { unread += 1 }
            if grouped[key] != nil {
                grouped[key]?.unreadIDs.append(contentsOf: unreadIDs)
                if grouped[key]?.actorIDs.contains(row.actor_id) == false { grouped[key]?.actorIDs.append(row.actor_id) }
            } else {
                let display = row.display
                let name = display?.actor?.display_name
                grouped[key] = InboxEntry(id: key, kind: row.notification_type, createdAt: date, unreadIDs: unreadIDs,
                                          actorIDs: [row.actor_id], actorName: name?.isEmpty == false ? name : display?.actor?.user_name,
                                          avatarURL: DisplayEmoji.assetURL(display?.actor?.avatar_url, relativeTo: server),
                                          channelID: row.channel_id, channelName: display?.channel?.channel_name,
                                          messageID: row.message_id, content: display?.message?.content,
                                          reaction: nil, pendingFollow: false, noticeID: row.id, activityID: nil,
                                          joinedContext: display.map { InboxContext(message: $0.message, reactions: $0.reactions ?? []) })
            }
            if let message = row.message_id, ["reply", "mention", "reaction"].contains(row.notification_type) {
                let kind = row.notification_type == "reaction" ? "like" : "reply"
                let mirrorID = "\(kind):\(row.actor_id):\(message)"
                mirrors[mirrorID, default: (key, [])].unreadIDs.formUnion(unreadIDs)
            }
        }
        var oldest: Date?
        var fetchedMirrors: Set<String> = []
        for row in federated {
            let isUnread = !row.is_read && !acknowledged.contains(row.id)
            let date = ZooDate.parse(row.created_at) ?? .distantPast
            oldest = min(date, oldest ?? date)
            if isUnread, let post = row.post_id, !post.isEmpty, ["like", "repost", "reply"].contains(row.kind) {
                unreadByPost[post, default: []].insert(row.id)
            }
            if row.actor_id.hasPrefix("local:"), let post = row.post_id, !post.isEmpty,
               let mirror = mirrors["\(row.kind):\(row.actor_id.dropFirst(6)):\(post)"] {
                if !mirror.unreadIDs.isEmpty { unreadByPost[post, default: []].formUnion(mirror.unreadIDs) }
                fetchedMirrors.insert(mirror.key)
                if isUnread {
                    grouped[mirror.key]?.unreadIDs.append(row.id)
                    if !mirror.unreadIDs.isEmpty { unread -= 1 }
                }
                continue
            }
            let key = "activitypub:\(row.id)"
            let imageID = row.avatar?.image_id
            let imageURL = imageID.flatMap { id in
                id.count == 64 && id.allSatisfy(\.isHexDigit)
                    ? DisplayEmoji.assetURL("/api/activitypub/emoji-images/\(id)", relativeTo: server) : nil
            }
            grouped[key] = InboxEntry(id: key, kind: row.kind, createdAt: date, unreadIDs: isUnread ? [row.id] : [],
                                      actorIDs: [row.actor_id], actorName: row.display_name, avatarURL: imageURL,
                                      channelID: nil, channelName: nil, messageID: row.post_id, content: row.content,
                                      reaction: row.displayReaction, pendingFollow: row.pending, noticeID: row.id,
                                      activityID: row.activity_id, joinedContext: nil)
        }
        // 通知一覧の次ページに隠れている投稿も、会話で表示されたら既読にできる。
        for entry in grouped.values where entry.isUnread {
            if let channel = entry.channelID, let message = entry.messageID {
                unreadByMessage[channel, default: [:]][message, default: []].formUnion(entry.unreadIDs)
            }
        }
        entries = grouped.values.filter { !more || fetchedMirrors.contains($0.id) || $0.createdAt >= (oldest ?? .distantPast) }
            .sorted { ($0.createdAt, $0.id) > ($1.createdAt, $1.id) }
        unreadCount = max(0, unread)
    }
}
