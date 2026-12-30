import Foundation

struct Person: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var user_name: String
    var display_name: String
    var is_bot: Bool = false
    var is_admin: Bool? = nil
    var is_deactivated: Bool = false
    var avatar_url: String? = nil
    /// ボットのとき、そのアプリ。旧形式のブロックの操作先に使う（Web の `message.app_id`）。
    var app_id: String? = nil
    /// 利用者から DM を始められる Bot か（承認済み・dm_enabled・通知専用でない。Web の `bot_dm_enabled`）。
    var bot_dm_enabled: Bool = false
    /// ステータス（`users` の列）。期限を過ぎた値も、サーバーの保守処理が消すまでは残るので、表示は `status(at:)` で判定する。
    var status_text: String = ""
    var status_emoji: String = ""
    /// Electric は「2026-12-27 03:15:00+00」、REST は RFC 3339。無期限は `nil`。
    var status_expires_at: String? = nil
    /// 本人のプロフィールの版（`users.profile_rev`）。保存のたびにサーバーが 1 つ進める。列を持たない旧サーバー・保存済みの名簿は `nil`。
    var profile_rev: Int64? = nil

    var name: String { display_name.isEmpty ? user_name : display_name }

    var avatarURL: URL? {
        guard let avatar_url, avatar_url.utf8.count <= 2048,
              let url = URL(string: avatar_url), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.absoluteString.utf8.count <= 2048 else { return nil }
        return url
    }
}

extension Person {
    /// zoobot のような標準 App は、同梱アセットを相対パス（/icons/icon-192.png）の avatar_url で持つ。
    /// 接続先のサーバーを補って https の URL にする（Web は同じオリジンから読む）。それ以外は変えない。
    func resolved(relativeTo server: String) -> Self {
        guard let avatar_url, avatar_url.hasPrefix("/"), !avatar_url.hasPrefix("//"),
              let absolute = DisplayEmoji.assetURL(avatar_url, relativeTo: server) else { return self }
        var result = self
        result.avatar_url = absolute.absoluteString
        return result
    }

    init(from decoder: any Decoder) throws {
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
        // ステータスを読めなくても、名簿の行そのものは使えるようにする（旧サーバー・保存済みの名簿は列を持たない）。
        status_text = (try? values.decodeIfPresent(String.self, forKey: .status_text)) ?? ""
        status_emoji = (try? values.decodeIfPresent(String.self, forKey: .status_emoji)) ?? ""
        status_expires_at = try? values.decodeIfPresent(String.self, forKey: .status_expires_at)
        profile_rev = OwnProfile.revision(values, .profile_rev)
    }
}
