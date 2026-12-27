import Foundation
import ZooCore

/// 固定応答のサービスのみを代替し、一覧の整合・権限判定・更新後の再取得は実アプリと同じ Store で行う。
@MainActor
final class DirectoryFixture: DirectoryClient {
    static let general = "11111111-1111-4111-8111-111111111111"
    static let dm = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    static let parent = "22222222-2222-4222-8222-222222222222"
    static let reply = "77777777-7777-4777-8777-777777777777"
    static let user = Person(id: "me", user_name: "me", display_name: "自分")
    let people = [user, Person(id: "sakura", user_name: "sakura", display_name: "さくら"),
                  Person(id: "aoi", user_name: "aoi", display_name: "あおい"),
                  Person(id: "bot", user_name: "bot", display_name: "通知ボット", is_bot: true, bot_dm_enabled: true)]
    var channels: [Channel] = [
        Channel(id: general, channel_name: "general", is_private: false, is_dm: false, created_user_id: "me"),
        Channel(id: dm, channel_name: "dm:me:sakura", is_private: true, is_dm: true, posting_policy: "members"),
        Channel(id: "public", channel_name: "雑談", is_private: false, is_dm: false, created_user_id: "sakura", posting_policy: "members")
    ]
    private var members: [String: Set<String>] = [general: ["me", "sakura"], dm: ["me", "sakura"], "public": ["sakura"]]
    private var leftDirectMessages: [Set<String>: Channel] = [:]
    private var nextGroupID = 1
    private var unread: Set<String> = [general]
    private var pins: [String] = []
    private var version: Int64 = 0
    private var threadMembership: [String: String] = [parent: "joined"]
    private var threadChannels: [String: String] = [parent: general]
    var levels: [String: ChannelNotificationLevel] = [:]
    var readNotices: Set<String> = []
    var followAccepted: Bool?

    func registerThread(_ parent: String, channelID: String) { threadChannels[parent] = channelID }

    func removeThread(_ id: String) {
        threadChannels[id] = nil
        threadMembership[id] = nil
    }

    func joinedThreads(before: String?, through: String?) async throws -> ChannelThreadPage {
        let items = threadMembership.keys.sorted().compactMap { id -> ChannelThreadSummary? in
            guard threadMembership[id] == "joined", let channelID = threadChannels[id], members[channelID]?.contains("me") == true else { return nil }
            return ChannelThreadSummary(id: id, channel_id: channelID,
                                        content: id == Self.parent ? "会議の資料です。" : "スレッド", thread_archive_at: nil, reply_count: 1)
        }
        return ChannelThreadPage(items: items, next_cursor: nil)
    }

    func channelPins(allowOfflineFallback: Bool) async throws -> ChannelPins {
        ChannelPins(pins: pins.enumerated().map { ChannelPin(channel_id: $0.element, position: Int64($0.offset)) },
                    version: version)
    }

    func observeChannelPinChanges(receive: @MainActor () -> Void) async throws {
        receive()
    }

    func setChannelPinned(id: String, pinned: Bool, expectedVersion: Int64) async throws -> ChannelPins {
        guard pins.contains(id) != pinned else { return try await channelPins(allowOfflineFallback: false) }
        guard version == expectedVersion else { throw ZooError.rejected(409, "") }
        pins.removeAll { $0 == id }
        if pinned { pins.append(id) }
        version += 1
        return try await channelPins(allowOfflineFallback: false)
    }

    func directorySnapshot() async throws -> (people: [Person], fresh: Bool) { (people, true) }

    func members(channelID: String) async throws -> [ChannelMembership] {
        (members[channelID] ?? []).sorted().map { ChannelMembership(channel_id: channelID, user_id: $0) }
    }

    var readStates: [ChannelReadState] {
        channels.filter { members[$0.id]?.contains("me") == true && $0.archive_at == nil }.map {
            ChannelReadState(channel_id: $0.id, has_unread: unread.contains($0.id), last_read_at: nil)
        }
    }

    func readState(channelID: String, allowCached: Bool, boundary: Bool) async throws -> ChannelReadState {
        ChannelReadState(channel_id: channelID, has_unread: unread.contains(channelID), last_read_at: nil)
    }

    func markChannelRead(channelID: String) async throws -> ChannelReadState {
        unread.remove(channelID)
        return try await readState(channelID: channelID, allowCached: false, boundary: false)
    }

    func createChannel(id: String, name: String, description: String, isPrivate: Bool, encrypted: Bool) async throws -> Channel {
        let channel = Channel(id: id, channel_name: name, description: description, is_private: isPrivate,
                              is_dm: false, encrypted: encrypted, created_user_id: "me")
        members[id] = ["me"]
        channels.append(channel)
        return channel
    }

    private func update(_ id: String, _ change: (inout Channel) -> Void) throws -> Channel {
        guard let index = channels.firstIndex(where: { $0.id == id }) else { throw ZooError.invalidResponse }
        change(&channels[index])
        return channels[index]
    }

    func updateChannel(id: String, name: String?, description: String) async throws -> Channel {
        try update(id) {
            if let name { $0.channel_name = name }
            $0.description = description
        }
    }

    func archiveChannel(id: String) async throws -> Channel {
        try update(id) { $0.archive_at = "2026-11-22T00:00:00Z" }
    }

    func unarchiveChannel(id: String) async throws -> Channel {
        try update(id) { $0.archive_at = nil }
    }

    func leaveChannel(id: String) async throws {
        if let channel = channels.first(where: { $0.id == id }), channel.is_dm, !channel.isGroupDM,
           let pair = members[id] {
            leftDirectMessages[pair] = channel
        }
        members[id]?.remove("me")
        pins.removeAll { $0 == id }
        unread.remove(id)
        if channels.first(where: { $0.id == id })?.is_private == true {
            channels.removeAll { $0.id == id }
        }
    }

    func addChannelMember(id: String, userID: String) async throws { members[id, default: []].insert(userID) }
    func removeChannelMember(id: String, userID: String) async throws { members[id]?.remove(userID) }
    func joinChannel(id: String) async throws { try await addChannelMember(id: id, userID: "me") }

    func threadDetails(id: String, participants: Bool) async throws -> ThreadDetails {
        let membership = threadMembership[id] ?? "none"
        let participantsList = people.filter { $0.id == "sakura" || ($0.id == "me" && membership == "joined") }
            .map { ThreadParticipant(id: $0.id, user_name: $0.user_name, display_name: $0.display_name, avatar_url: nil) }
        guard let channelID = threadChannels[id] else { throw ZooError.invalidResponse }
        return ThreadDetails(id: id, channel_id: channelID, membership: membership, can_participate: true,
                             thread_archive_at: nil, root_deleted: false, participant_count: participantsList.count,
                             participants: participants ? participantsList : nil)
    }

    func changeThread(id: String, action: ThreadAction) async throws -> ThreadDetails {
        if action != .unarchive { threadMembership[id] = action == .join ? "joined" : "left" }
        return try await threadDetails(id: id, participants: false)
    }

    func directMessage(userIDs: [String], encrypted: Bool) async throws -> Channel {
        let participants = Set(userIDs + ["me"])
        if userIDs.count == 1, let previous = leftDirectMessages.removeValue(forKey: participants) {
            channels.append(previous)
            members[previous.id] = participants
        }
        let pair = (userIDs + ["me"]).sorted().joined(separator: ":")
        let name = userIDs.count == 1 ? (encrypted ? "edm:" : "dm:") + pair : "dm:group:" + userIDs.joined(separator: ":")
        if let index = channels.firstIndex(where: {
            $0.is_dm && members[$0.id] == participants && (userIDs.count == 1 || ($0.encrypted == true) == encrypted)
        }) {
            // 既存の 1 対 1 DM は同じ ID のまま暗号化し、以後は平文を指定しても暗号化した DM を返す。
            if encrypted, userIDs.count == 1 {
                channels[index].channel_name = name
                channels[index].encrypted = true
            }
            return channels[index]
        }
        let id: String
        if userIDs.count == 1 {
            id = (encrypted ? "edm-" : "dm-") + userIDs[0]
        } else {
            // 退出したグループは同じ宛先でも別の会話として開始する。
            id = "dm-group-\(nextGroupID)"
            nextGroupID += 1
        }
        let channel = Channel(id: id, channel_name: name, is_private: true, is_dm: true, encrypted: encrypted, posting_policy: "members")
        members[id] = participants
        channels.append(channel)
        return channel
    }
}

extension DirectoryFixture: EmojiCatalogClient {
    func emojiCatalog(ifNoneMatch etag: String?) async throws -> EmojiCatalogResponse? {
        guard etag != "sample-1" else { return nil }
        let stamp = WorkspaceEmoji(name: "stamp", url: serverURL + "/stamp.png", category: "お知らせ", aliases: ["notice"])
        return EmojiCatalogResponse(emojis: [stamp], etag: "sample-1")
    }

    func emojiAccounts() async throws -> [EmojiAccount] {
        [EmojiAccount(username: "sakura", display_name: "さくら", avatar_url: serverURL + "/sakura.png")]
    }

    func kitchenImage(_ value: String) async -> URL? {
        let source = #"{"emojis":[["1f600","😀","笑顔"],["1f431","🐱","猫"]],"dates":["20230301"],"pairs":{"0_1":0}}"#
        guard let parts = ReactionEmoji.kitchenParts(value),
              let catalog = try? ReactionEmoji.KitchenCatalog(data: Data(source.utf8)) else { return nil }
        return catalog.imageURL(left: parts[0], right: parts[1])
    }
}
