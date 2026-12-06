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
    // 送信を止めるための合成値を、サーバーで観測した暗号化履歴へ混ぜない。
    var encryptionIsLocalOverride = false

    var withoutEncryptionOverride: Channel {
        var original = self
        if encryptionIsLocalOverride { original.encrypted = false }
        original.encryptionIsLocalOverride = false
        return original
    }

    private enum CodingKeys: String, CodingKey {
        case id, channel_name, description, is_private, is_dm, archive_at, deleted_at, encrypted, created_user_id, updated_at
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
        try values.encodeIfPresent(updated_at, forKey: .updated_at)
    }

    var canPost: Bool { archive_at == nil && deleted_at == nil && encrypted != true }
    var canCall: Bool { archive_at == nil && deleted_at == nil }
    var symbol: String { encrypted == true ? "lock.shield" : is_dm ? "bubble.left.and.bubble.right" : is_private ? "lock" : "number" }

    func canManage(by user: Person) -> Bool {
        !is_dm && deleted_at == nil && archive_at == nil && !user.is_deactivated &&
        (created_user_id == user.id || user.is_admin == true)
    }

    private func isManager(_ user: Person) -> Bool {
        !user.is_deactivated && (created_user_id == user.id || user.is_admin == true)
    }

    /// アーカイブ済みのチャンネルを元に戻せる人（作成者か管理者）。
    func canUnarchive(by user: Person) -> Bool {
        !is_dm && deleted_at == nil && archive_at != nil && isManager(user)
    }

    /// メンバーを追加できる人。公開チャンネルはメンバーも追加できる（サーバーの規則に合わせる）。
    func canAddMember(by user: Person, isMember: Bool) -> Bool {
        guard !is_dm, deleted_at == nil, archive_at == nil, !user.is_deactivated else { return false }
        return isManager(user) || (!is_private && isMember)
    }

    /// メンバーを外せる人。対象が管理者かどうかは端末では分からないので、サーバーの 403 に任せる。
    func canRemoveMember(_ target: Person, by user: Person) -> Bool {
        !is_dm && deleted_at == nil && archive_at == nil && isManager(user) &&
        target.id != user.id && target.id != created_user_id
    }

    /// 自分で退出できる。作成者は退出できない（DM を除く）。
    func canLeave(by user: Person, isMember: Bool) -> Bool {
        !is_dm && deleted_at == nil && archive_at == nil && isMember && !user.is_deactivated && created_user_id != user.id
    }
}

struct ChannelReadState: Codable, Sendable {
    let channel_id: String
    var has_unread: Bool
    let last_read_at: String?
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
