import Foundation

struct Channel: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var channel_name: String
    var description: String?
    var is_private: Bool
    var is_dm: Bool
    var archive_at: String?
    var deleted_at: String?
    var encrypted: Bool?
    var created_user_id: String? = nil
    var updated_at: String? = nil
    var posting_policy: String? = nil
    // 送信を止めるための合成値を、サーバーで観測した暗号化履歴へ混ぜない。
    var encryptionIsLocalOverride = false

    var withoutEncryptionOverride: Channel {
        var original = self
        if encryptionIsLocalOverride { original.encrypted = false }
        original.encryptionIsLocalOverride = false
        return original
    }

    private enum CodingKeys: String, CodingKey {
        case id, channel_name, description, is_private, is_dm, archive_at, deleted_at, encrypted, created_user_id, updated_at, posting_policy
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(channel_name, forKey: .channel_name)
        try values.encodeIfPresent(description, forKey: .description)
        try values.encode(is_private, forKey: .is_private)
        try values.encode(is_dm, forKey: .is_dm)
        try values.encodeIfPresent(archive_at, forKey: .archive_at)
        try values.encodeIfPresent(deleted_at, forKey: .deleted_at)
        try values.encodeIfPresent(withoutEncryptionOverride.encrypted, forKey: .encrypted)
        try values.encodeIfPresent(created_user_id, forKey: .created_user_id)
        try values.encodeIfPresent(posting_policy, forKey: .posting_policy)
        try values.encodeIfPresent(updated_at, forKey: .updated_at)
    }

    var isGroupDM: Bool { is_dm && channel_name.hasPrefix("dm:group:") }
    /// 自分自身との DM（メモ用）。名前は `dm:<自分>:<自分>`（暗号化は `edm:`）。docs/self-dm.md
    func isSelfDM(userID: String) -> Bool {
        is_dm && (channel_name == "dm:\(userID):\(userID)" || channel_name == "edm:\(userID):\(userID)")
    }
    /// 同じ 2 人（自分自身との DM を含む）の暗号化 1 対 1 DM がローカル一覧にあるか。
    static func hasExistingEncryptedOneToOneDM(in channels: [Channel], currentUserID: String, targetUserID: String) -> Bool {
        let pair = [currentUserID, targetUserID].sorted()
        let encryptedName = "edm:\(pair[0]):\(pair[1])"
        return channels.contains {
            $0.is_dm && $0.deleted_at == nil && $0.encrypted == true && $0.channel_name == encryptedName
        }
    }
    /// 同じ 2 人（自分自身との DM を含む）の平文 1 対 1 DM がローカル一覧にあり、暗号化 DM がないか。
    static func hasExistingPlainOneToOneDM(in channels: [Channel], currentUserID: String, targetUserID: String) -> Bool {
        if hasExistingEncryptedOneToOneDM(in: channels, currentUserID: currentUserID, targetUserID: targetUserID) {
            return false
        }
        let pair = [currentUserID, targetUserID].sorted()
        let plainName = "dm:\(pair[0]):\(pair[1])"
        return channels.contains {
            $0.is_dm && $0.deleted_at == nil && $0.encrypted != true && $0.channel_name == plainName
        }
    }
    var canPost: Bool { archive_at == nil && deleted_at == nil && encrypted != true }
    var canCall: Bool { archive_at == nil && deleted_at == nil }
    var symbol: String { encrypted == true ? "lock.shield" : is_dm ? "bubble.left.and.bubble.right" : is_private ? "lock" : "number" }

    // 単件取得や更新の応答には投稿ポリシーがないため、一覧で確認した値を引き継ぐ。
    func retainingPostingPolicy(from current: Channel?) -> Channel {
        guard posting_policy == nil, let current, current.id == id else { return self }
        var result = self
        result.posting_policy = current.posting_policy
        return result
    }

    func canManage(by user: Person) -> Bool {
        archive_at == nil && canAdminister(by: user)
    }

    func canAdminister(by user: Person) -> Bool {
        !is_dm && deleted_at == nil && !user.is_deactivated &&
        (created_user_id == user.id || user.is_admin == true)
    }

    func canAddMembers(by user: Person, joined: Bool) -> Bool {
        !is_dm && deleted_at == nil && archive_at == nil && !user.is_deactivated &&
        (encrypted != true || joined) && (canAdminister(by: user) || (!is_private && joined))
    }

    func canRemoveMember(_ member: Person, by user: Person) -> Bool {
        canManage(by: user) && member.id != user.id && member.id != created_user_id && member.is_admin != true
    }

    func canLeave(by user: Person, joined: Bool) -> Bool {
        joined && deleted_at == nil && !user.is_deactivated && (is_dm || created_user_id != user.id)
    }
}

struct ChannelReadState: Codable, Sendable {
    let channel_id: String
    var has_unread: Bool
    let last_read_at: String?
    /// `read-state?boundary=1` のときだけ入る。最初の未読（他の人の親投稿）。なし・作者が多すぎて確定できないときは `nil`。
    var unread_boundary: UnreadBoundary? = nil
}

struct UnreadBoundary: Codable, Sendable, Equatable {
    let id: String
    let created_at: String
}

extension Channel {
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        channel_name = try values.decode(String.self, forKey: .channel_name)
        description = try values.decodeIfPresent(String.self, forKey: .description)
        archive_at = try values.decodeIfPresent(String.self, forKey: .archive_at)
        deleted_at = try values.decodeIfPresent(String.self, forKey: .deleted_at)
        created_user_id = try values.decodeIfPresent(String.self, forKey: .created_user_id)
        posting_policy = try values.decodeIfPresent(String.self, forKey: .posting_policy)
        updated_at = try values.decodeIfPresent(String.self, forKey: .updated_at)
        func flag(_ key: CodingKeys) throws -> Bool? {
            guard let raw = try values.decodeIfPresent(JSONValue.self, forKey: key) else { return nil }
            switch raw {
            case .bool(let value): return value
            case .string("true"), .string("t"): return true
            case .string("false"), .string("f"): return false
            default: throw ZooError.invalidResponse
            }
        }
        guard let privateFlag = try flag(.is_private), let dmFlag = try flag(.is_dm) else { throw ZooError.invalidResponse }
        is_private = privateFlag
        is_dm = dmFlag
        encrypted = try flag(.encrypted)
    }
}

struct ChannelMembership: Decodable, Sendable {
    let channel_id: String
    let user_id: String
}
