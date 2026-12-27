import Foundation

public struct DirectoryFilter: Encodable, Sendable {
    public private(set) var text = ""
    public private(set) var unreadOnly = false

    public init() {}

    public enum Action {
        case setText(String)
        case setUnreadOnly(Bool)
    }

    public mutating func send(action: Action) {
        switch action {
        case .setText(let text): self.text = text
        case .setUnreadOnly(let value): unreadOnly = value
        }
    }

    public func visible(_ channels: [Channel], directMessages: Bool, includesDirectMessages: Bool = false,
                        joined: Set<String>, pins: [String],
                        unread: Set<String>, name: (Channel) -> String) -> [Channel] {
        let pinned = Set(pins)
        return channels.filter {
            ($0.is_dm == directMessages || (includesDirectMessages && $0.is_dm)) && $0.archive_at == nil && (joined.contains($0.id) || pinned.contains($0.id)) &&
            (!unreadOnly || unread.contains($0.id)) &&
            (text.isEmpty || name($0).localizedStandardContains(text) ||
             ($0.description ?? "").localizedStandardContains(text))
        }
    }

    public func showsSelfDM(_ channels: [Channel], joined: Set<String>, me: Person) -> Bool {
        guard !unreadOnly, text.isEmpty || "\(me.name)（自分）".localizedStandardContains(text) else { return false }
        return !channels.contains {
            $0.isSelfDM(userID: me.id) && $0.archive_at == nil && joined.contains($0.id)
        }
    }

    public static func browse(_ channels: [Channel], joined: Set<String>, search: String, includeArchived: Bool) -> [Channel] {
        channels.filter { channel in
            guard !channel.is_dm,
                  search.isEmpty || channel.channel_name.localizedStandardContains(search) else { return false }
            let member = joined.contains(channel.id)
            if channel.archive_at != nil { return includeArchived && (!channel.is_private || member) }
            return !channel.is_private && !member
        }
    }

    public static func candidates(_ people: [Person], excluding members: [Person], search: String) -> [Person] {
        let ids = Set(members.map(\.id))
        return people.filter {
            !ids.contains($0.id) && !$0.is_bot && !$0.is_deactivated &&
            (search.isEmpty || $0.name.localizedStandardContains(search) || $0.user_name.localizedStandardContains(search))
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }
}

public struct DirectMessageSelection: Sendable {
    public private(set) var recipients: Set<String> = []
    public private(set) var encrypted = false
    public private(set) var search = ""

    public init() {}

    public enum Action {
        case search(String)
        case toggle(Person)
        case setEncrypted(Bool)
        case reconcile
    }

    public mutating func send(action: Action, people: [Person], userID: String, drafting: Bool) {
        switch action {
        case .search(let text): search = text
        case .setEncrypted(let value): encrypted = !drafting && value
        case .toggle(let person):
            if recipients.contains(person.id) { recipients.remove(person.id) }
            else if recipients.count < (drafting ? 1 : 9), eligible(person, userID: userID, drafting: drafting) {
                if person.id == userID { recipients = [userID] }
                else { recipients.insert(person.id) }
            }
        case .reconcile: break
        }
        recipients.formIntersection(eligibleIDs(people, userID: userID, drafting: drafting))
    }

    /// 退出済みの平文 DM や同期前の状態は一覧に現れない。暗号化済みと分かる 1 対 1 DM だけ確認を省く。
    public func encryptionConfirmation(in channels: [Channel], userID: String) -> String? {
        guard encrypted, recipients.count == 1, let targetID = recipients.first,
              !Channel.hasExistingEncryptedOneToOneDM(in: channels, currentUserID: userID, targetUserID: targetID) else { return nil }
        let hasExistingPlainDM = Channel.hasExistingPlainOneToOneDM(in: channels, currentUserID: userID, targetUserID: targetID)
        return hasExistingPlainDM
            ? "一度暗号化すると、もとの平文には戻せません。\n暗号化する前のメッセージは「ここから暗号化されています」の区切りの前にそのまま残ります（あとから編集できません）。\nこれから送るメッセージは、確認済みの端末だけが読めます。"
            : "同じ相手との平文DMがすでにある場合は、そのDMが暗号化に切り替わり、もとの平文には戻せません。\n暗号化する前のメッセージは「ここから暗号化されています」の区切りの前にそのまま残ります（あとから編集できません）。\nこれから送るメッセージは、確認済みの端末だけが読めます。"
    }

    /// 自分は単独の宛先だけに使い、暗号化やショートカットの下書きでは Bot を除く。
    private func eligible(_ person: Person, userID: String, drafting: Bool) -> Bool {
        guard !person.is_deactivated else { return false }
        if person.id == userID { return !drafting && (recipients.isEmpty || recipients == [userID]) }
        return !person.is_bot || (!drafting && !encrypted && person.bot_dm_enabled)
    }

    public func eligibleIDs(_ people: [Person], userID: String, drafting: Bool) -> Set<String> {
        Set(people.filter { eligible($0, userID: userID, drafting: drafting) }.map(\.id))
    }

    public func candidates(_ people: [Person], userID: String, drafting: Bool) -> [Person] {
        people.filter {
            eligible($0, userID: userID, drafting: drafting) &&
            (recipients.contains($0.id) || search.isEmpty || $0.name.localizedStandardContains(search) ||
             $0.user_name.localizedStandardContains(search))
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }
}
