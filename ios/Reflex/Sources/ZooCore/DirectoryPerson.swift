import Foundation

public struct Person: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public var user_name: String
    public var display_name: String
    public var is_bot: Bool = false
    public var is_admin: Bool? = nil
    public var is_deactivated: Bool = false
    public var avatar_url: String? = nil
    /// ボットのとき、そのアプリ。旧形式のブロックの操作先に使う（Web の `message.app_id`）。
    public var app_id: String? = nil
    /// 利用者から DM を始められる Bot か（承認済み・dm_enabled・通知専用でない。Web の `bot_dm_enabled`）。
    public var bot_dm_enabled: Bool = false

    public var name: String { display_name.isEmpty ? user_name : display_name }

    public var avatarURL: URL? {
        guard let avatar_url, avatar_url.utf8.count <= 2048,
              let url = URL(string: avatar_url), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.absoluteString.utf8.count <= 2048 else { return nil }
        return url
    }

    public init(id: String, user_name: String, display_name: String, is_bot: Bool = false,
                is_admin: Bool? = nil, is_deactivated: Bool = false, avatar_url: String? = nil,
                app_id: String? = nil, bot_dm_enabled: Bool = false) {
        self.id = id
        self.user_name = user_name
        self.display_name = display_name
        self.is_bot = is_bot
        self.is_admin = is_admin
        self.is_deactivated = is_deactivated
        self.avatar_url = avatar_url
        self.app_id = app_id
        self.bot_dm_enabled = bot_dm_enabled
    }
}

extension Person {
    /// zoobot のような標準 App は、同梱アセットを相対パス（/icons/icon-192.png）の avatar_url で持つ。
    /// 接続先のサーバーを補って https の URL にする（Web は同じオリジンから読む）。それ以外は変えない。
    public func resolved(relativeTo server: String) -> Self {
        guard let avatar_url, avatar_url.hasPrefix("/"), !avatar_url.hasPrefix("//"),
              let absolute = DisplayEmoji.assetURL(avatar_url, relativeTo: server) else { return self }
        var result = self
        result.avatar_url = absolute.absoluteString
        return result
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        user_name = try values.decode(String.self, forKey: .user_name)
        display_name = try values.decode(String.self, forKey: .display_name)
        avatar_url = try values.decodeIfPresent(String.self, forKey: .avatar_url)
        app_id = try values.decodeIfPresent(String.self, forKey: .app_id)
        // REST は Bool、Electric は PostgreSQL の真偽値を文字列で返す。
        func flag(_ key: CodingKeys) throws -> Bool? {
            guard let raw = try values.decodeIfPresent(JSONValue.self, forKey: key) else { return nil }
            switch raw {
            case .bool(let value): return value
            case .string("true"), .string("t"): return true
            case .string("false"), .string("f"): return false
            default:
                throw DecodingError.dataCorruptedError(forKey: key, in: values, debugDescription: "ユーザー属性の真偽値を読み取れません。")
            }
        }
        guard let bot = try flag(.is_bot) else { throw DecodingError.keyNotFound(CodingKeys.is_bot, .init(codingPath: decoder.codingPath, debugDescription: "ユーザー種別がありません。")) }
        is_bot = bot
        is_admin = try flag(.is_admin)
        is_deactivated = try flag(.is_deactivated) ?? false
        bot_dm_enabled = try flag(.bot_dm_enabled) ?? false
    }
}
