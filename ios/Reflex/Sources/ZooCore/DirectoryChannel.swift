import Foundation

public struct Channel: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public var channel_name: String
    public var description: String?
    public var is_private: Bool
    public var is_dm: Bool
    public var archive_at: String?
    public var deleted_at: String?
    public var encrypted: Bool?
    public var created_user_id: String? = nil
    public var updated_at: String? = nil
    public var posting_policy: String? = nil
    // 送信を止めるための合成値を、サーバーで観測した暗号化履歴へ混ぜない。
    public var encryptionIsLocalOverride = false

    public var withoutEncryptionOverride: Channel {
        var original = self
        if encryptionIsLocalOverride { original.encrypted = false }
        original.encryptionIsLocalOverride = false
        return original
    }

    private enum CodingKeys: String, CodingKey {
        case id, channel_name, description, is_private, is_dm, archive_at, deleted_at, encrypted, created_user_id, updated_at, posting_policy
    }

    public func encode(to encoder: any Encoder) throws {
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

    public var isGroupDM: Bool { is_dm && channel_name.hasPrefix("dm:group:") }
    /// 自分自身との DM（メモ用）。名前は `dm:<自分>:<自分>`（暗号化は `edm:`）。docs/self-dm.md
    public func isSelfDM(userID: String) -> Bool {
        is_dm && (channel_name == "dm:\(userID):\(userID)" || channel_name == "edm:\(userID):\(userID)")
    }
    /// 同じ 2 人（自分自身との DM を含む）の暗号化 1 対 1 DM がローカル一覧にあるか。
    public static func hasExistingEncryptedOneToOneDM(in channels: [Channel], currentUserID: String, targetUserID: String) -> Bool {
        let pair = [currentUserID, targetUserID].sorted()
        let encryptedName = "edm:\(pair[0]):\(pair[1])"
        return channels.contains {
            $0.is_dm && $0.deleted_at == nil && $0.encrypted == true && $0.channel_name == encryptedName
        }
    }
    /// 同じ 2 人（自分自身との DM を含む）の平文 1 対 1 DM がローカル一覧にあり、暗号化 DM がないか。
    public static func hasExistingPlainOneToOneDM(in channels: [Channel], currentUserID: String, targetUserID: String) -> Bool {
        if hasExistingEncryptedOneToOneDM(in: channels, currentUserID: currentUserID, targetUserID: targetUserID) {
            return false
        }
        let pair = [currentUserID, targetUserID].sorted()
        let plainName = "dm:\(pair[0]):\(pair[1])"
        return channels.contains {
            $0.is_dm && $0.deleted_at == nil && $0.encrypted != true && $0.channel_name == plainName
        }
    }
    public func directMessagePeer(me: Person, people: [String: Person], directory: [String: Person]? = nil) -> Person? {
        guard is_dm, !isGroupDM else { return nil }
        if isSelfDM(userID: me.id) { return me }
        let ids = channel_name.split(separator: ":").dropFirst().map(String.init).filter { $0 != me.id }
        guard ids.count == 1 else { return nil }
        // ショートカットから起動した直後は、共有ユーザーより先に宛先の名簿が届く。
        return people[ids[0]] ?? directory?[ids[0]]
    }

    public func displayName(me: Person, people: [String: Person], directory: [String: Person]? = nil, groupMembers: [String]) -> String {
        guard is_dm else { return channel_name }
        if isSelfDM(userID: me.id) { return "\(me.name)（自分）" }
        if isGroupDM {
            let names = groupMembers.filter { $0 != me.id }.compactMap { people[$0]?.name }
                .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            guard !names.isEmpty else { return "グループDM" }
            let summary = names.prefix(3).joined(separator: "、")
            return names.count > 3 ? "\(summary) ほか\(names.count - 3)人" : summary
        }
        return directMessagePeer(me: me, people: people, directory: directory)?.name ?? "ダイレクトメッセージ"
    }

    public func requiresUnlock(encryptionReady: @autoclosure () -> Bool) -> Bool {
        encrypted == true && !encryptionReady()
    }

    public func allowsPosting(encryptionReady: @autoclosure () -> Bool) -> Bool {
        archive_at == nil && deleted_at == nil && !requiresUnlock(encryptionReady: encryptionReady())
    }

    public var canPost: Bool { allowsPosting(encryptionReady: false) }
    public var canCall: Bool { archive_at == nil && deleted_at == nil }
    public var symbol: String { encrypted == true ? "lock.shield" : is_dm ? "bubble.left.and.bubble.right" : is_private ? "lock" : "number" }

    // 単件取得や更新の応答には投稿ポリシーがないため、一覧で確認した値を引き継ぐ。
    public func retainingPostingPolicy(from current: Channel?) -> Channel {
        guard posting_policy == nil, let current, current.id == id else { return self }
        var result = self
        result.posting_policy = current.posting_policy
        return result
    }

    public func canReceiveForward(by user: Person, joined: Bool) -> Bool {
        joined && canPost && !channel_name.hasPrefix("edm:") && (posting_policy == "members" || canManage(by: user))
    }

    public func canManage(by user: Person) -> Bool {
        archive_at == nil && canAdminister(by: user)
    }

    public func isValidEdit(name: String, description: String) -> Bool {
        let unchangedName = name == channel_name
        let validName = !name.isEmpty && name.unicodeScalars.count <= 80 &&
            !["all", "channel", "everyone", "here", "general"].contains(name) &&
            name.range(of: #"\A[\p{L}\p{M}\p{N}_-]+\z"#, options: .regularExpression) != nil
        return (unchangedName || validName) && description.unicodeScalars.count <= 250 &&
            (!unchangedName || description != (self.description ?? ""))
    }

    public func canAdminister(by user: Person) -> Bool {
        !is_dm && deleted_at == nil && !user.is_deactivated &&
        (created_user_id == user.id || user.is_admin == true)
    }

    public func canAddMembers(by user: Person, joined: Bool) -> Bool {
        !is_dm && deleted_at == nil && archive_at == nil && !user.is_deactivated &&
        (encrypted != true || joined) && (canAdminister(by: user) || (!is_private && joined))
    }

    public func canRemoveMember(_ member: Person, by user: Person) -> Bool {
        canManage(by: user) && member.id != user.id && member.id != created_user_id && member.is_admin != true
    }

    public func canLeave(by user: Person, joined: Bool) -> Bool {
        joined && deleted_at == nil && !user.is_deactivated && (is_dm || created_user_id != user.id)
    }

    public init(id: String, channel_name: String, description: String? = nil, is_private: Bool, is_dm: Bool,
                archive_at: String? = nil, deleted_at: String? = nil, encrypted: Bool? = nil,
                created_user_id: String? = nil, updated_at: String? = nil,
                posting_policy: String? = nil, encryptionIsLocalOverride: Bool = false) {
        self.id = id
        self.channel_name = channel_name
        self.description = description
        self.is_private = is_private
        self.is_dm = is_dm
        self.archive_at = archive_at
        self.deleted_at = deleted_at
        self.encrypted = encrypted
        self.created_user_id = created_user_id
        self.updated_at = updated_at
        self.posting_policy = posting_policy
        self.encryptionIsLocalOverride = encryptionIsLocalOverride
    }
}

public struct ChannelReadState: Codable, Sendable {
    public let channel_id: String
    public var has_unread: Bool
    public let last_read_at: String?
    /// `read-state?boundary=1` のときだけ入る。最初の未読（他の人の親投稿）。なし・作者が多すぎて確定できないときは `nil`。
    public var unread_boundary: UnreadBoundary? = nil

    public init(channel_id: String, has_unread: Bool, last_read_at: String?,
                unread_boundary: UnreadBoundary? = nil) {
        self.channel_id = channel_id
        self.has_unread = has_unread
        self.last_read_at = last_read_at
        self.unread_boundary = unread_boundary
    }
}

public struct UnreadBoundary: Codable, Sendable, Equatable {
    public let id: String
    public let created_at: String

    public init(id: String, created_at: String) {
        self.id = id
        self.created_at = created_at
    }
}

extension Channel {
    public init(from decoder: any Decoder) throws {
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

public struct ChannelMembership: Decodable, Sendable {
    public let channel_id: String
    public let user_id: String

    public init(channel_id: String, user_id: String) {
        self.channel_id = channel_id
        self.user_id = user_id
    }
}
