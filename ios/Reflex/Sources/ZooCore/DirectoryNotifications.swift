import Foundation

public enum ChannelNotificationLevel: String, Codable, CaseIterable, Sendable {
    case all, mentions, mute

    public var title: String {
        switch self {
        case .all: "すべてのメッセージ"
        case .mentions: "メンション・返信など"
        case .mute: "ミュート（メンションを除く）"
        }
    }
}

public struct ChannelNotificationSetting: Codable, Equatable, Sendable {
    public let user_id: String
    public let channel_id: String
    public let notification_level: ChannelNotificationLevel

    public init(user_id: String, channel_id: String, notification_level: ChannelNotificationLevel) {
        self.user_id = user_id
        self.channel_id = channel_id
        self.notification_level = notification_level
    }
}

public struct ChannelNotificationSettings: Codable, Sendable {
    public let level: ChannelNotificationLevel

    public init(level: ChannelNotificationLevel) {
        self.level = level
    }
}

public struct ChannelNotificationSnapshot: Sendable {
    public let rows: [ChannelNotificationSetting]?
    public var transactionIDs: Set<UInt64> = []
    public var freshSnapshot = false

    public init(rows: [ChannelNotificationSetting]?, transactionIDs: Set<UInt64> = [],
                freshSnapshot: Bool = false) {
        self.rows = rows
        self.transactionIDs = transactionIDs
        self.freshSnapshot = freshSnapshot
    }
}
