import Foundation
import UIKit

@MainActor
protocol ChatClient: InboxClient, HomeClient, CallClient, TypingClient, PresenceClient, TimeZoneClient, GlobalSearchClient, AppInvokeClient, NotificationKeywordClient {
    var accountProfileURL: URL? { get }
    func publicProfile() async throws -> PublicProfile
    func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile
    /// 本人のステータスを保存し、保存後の値と版を返す（`PATCH /api/users/me/profile`）。
    /// `baseRev` は編集を開いた値の版（`base_rev`）。サーバーの版と違えば保存せず `ProfileConflict` を投げる。
    func updateStatus(_ status: UserStatus, baseRev: Int64?) async throws -> OwnProfile
    /// 本人のプロフィール（ステータス・版・在席・手動の離席・通知の一時停止）を読む（`GET /api/users/me/profile`）。
    /// セッションの開始時に 1 回だけ読み、在席の共有処理と本人のステータスで共有する。
    func ownStatus() async throws -> OwnProfile
    /// 相手のプロフィール（ステータスとタイムゾーン）を読む（`GET /api/users/{id}/profile`）。メンバー詳細を開いたときに 1 回だけ使う。
    /// 名簿にいる人はタイムゾーンだけを使い、名簿にいない人は名簿の初回の同期の後に読み、ステータスにも使う。永続キャッシュしない。
    func memberProfile(id: String) async throws -> MemberProfile
    func channels() async throws -> [Channel]
    func joinedThreads(before: String?, through: String?) async throws -> ChannelThreadPage
    func channel(id: String) async throws -> Channel
    /// 同じチャンネルに参加している人（`scope=shared`）。
    func people() async throws -> [Person]
    /// `fresh` が偽のときは、オフラインのため保存済みの共有ユーザーを返している。
    func peopleSnapshot() async throws -> (people: [Person], fresh: Bool)
    /// 全ユーザー。DM 作成・メンバー追加など、全員が必要な画面だけで使う。
    func allPeople() async throws -> [Person]
    /// `fresh` が偽のときは、オフラインのため保存済みの名簿を返している。
    func directorySnapshot() async throws -> (people: [Person], fresh: Bool)
    /// 全ユーザーの保存済み名簿。共有ユーザーだけの `cachedPeople()` とは別に持つ。
    func cachedDirectory() async throws -> [Person]?
    func person(id: String) async throws -> Person
    func channelPins(allowOfflineFallback: Bool) async throws -> ChannelPins
    func observeChannelPinChanges(receive: @MainActor () -> Void) async throws
    func setChannelPinned(id: String, pinned: Bool, expectedVersion: Int64) async throws -> ChannelPins
    /// テーマトピック（チャンネルのカテゴリ）。オフラインのときは保存済みの一覧を返す。
    func themeTopics() async throws -> ThemeTopicRegistry
    func members(channelID: String) async throws -> [ChannelMembership]
    func channelNotificationSettings(id: String) async throws -> ChannelNotificationSettings
    func setChannelNotificationSettings(id: String, level: ChannelNotificationLevel) async throws -> Envelope<ChannelNotificationSettings>
    func observeChannelNotificationSettings(receive: @MainActor (ChannelNotificationSnapshot) -> Void) async throws
    /// `boundary` が真のときは最初の未読の位置も返す（50 件より古い未読へ移動するときだけ使う。保存済みの値は使わない）。
    func readState(channelID: String, allowCached: Bool, boundary: Bool) async throws -> ChannelReadState
    func attachmentURL(id: String) async throws -> URL
    /// アプリが付けたファイル（`app_attachments`）の、署名つきの取得 URL。押したときだけ呼ぶ。
    func appFileURL(id: String) async throws -> URL
    func attachmentData(from url: URL) async throws -> Data
    func attachmentData(_ attachment: MessageAttachment, channelID: String?, reload: Bool) async throws -> Data
    /// タイムラインに出す画像。サーバーの縮小版（`thumbnail_url`）があればそれを取り、デコードした縮小画像を返す。
    /// 拡大表示・保存は `attachmentData`（原本）を使う。
    func attachmentPreviewImage(_ attachment: MessageAttachment, channelID: String?, reload: Bool) async throws -> UIImage
    func attachmentFile(_ attachment: MessageAttachment, channelID: String?) async throws -> AttachmentFile
    func readStates(allowCached: Bool) async throws -> [ChannelReadState]
    func observeMessages(channelID: String, receive: @MainActor ([Message]?) -> Void) async throws
    func resolveForwards(_ ids: [String]) async throws -> [String: ForwardResolution]
    func observeLinkedMessages(channelID: String, demand: LinkedMessageDemand, receive: @escaping @MainActor (String, Message?) -> Void) async throws
    func observeMessageFeed(channelID: String, request: MessageFeedRequest, receive: @MainActor (MessageFeedSnapshot) -> Void) async throws
    func cachedWorkspace() async throws -> CachedWorkspace?
    func cachedPeople() async throws -> [Person]?
    /// 保存済みのテーマトピック。チャンネル一覧など他の控えがなくても読む。
    func cachedThemeTopics() async throws -> ThemeTopicRegistry?
    func observeAttachments(channelID: String, receive: @MainActor ([MessageAttachment]?) -> Void) async throws
    func observeReactions(channelID: String, receive: @MainActor ([MessageReaction]?) -> Void) async throws
    func addReaction(messageID: String, emoji: String) async throws -> MessageReaction
    func removeReaction(messageID: String, emoji: String) async throws
    func emojis() async throws -> [WorkspaceEmoji]
    /// 一覧が `etag` から変わっていなければ `nil`（304）。
    func emojiCatalog(ifNoneMatch etag: String?) async throws -> EmojiCatalogResponse?
    func emojiAccounts() async throws -> [EmojiAccount]
    func upload(_ attachment: DraftAttachment, channelID: String) async throws -> String
    /// 暗号化チャンネルの添付の暗号文を上げ、添付の ID を返す。
    func uploadEncrypted(_ ciphertext: Data, channelID: String) async throws -> String
    func send(id: String, channelID: String, content: String, parentID: String?, attachmentIDs: [String], sensitiveAttachmentIDs: [String]) async throws -> Message
    func edit(id: String, content: String) async throws -> Message
    func delete(id: String) async throws
    func markRead(channelID: String, messageID: String) async throws
    func markChannelRead(channelID: String) async throws -> ChannelReadState
    func createChannel(id: String, name: String, description: String, isPrivate: Bool, encrypted: Bool) async throws -> Channel
    func updateChannel(id: String, name: String?, description: String) async throws -> Channel
    func archiveChannel(id: String) async throws -> Channel
    func unarchiveChannel(id: String) async throws -> Channel
    func leaveChannel(id: String) async throws
    func addChannelMember(id: String, userID: String) async throws
    func removeChannelMember(id: String, userID: String) async throws
    /// `participants` が false のとき、参加者一覧を付けない（参加状態だけを読む。ヘッダーの操作の判定用）。
    func threadDetails(id: String, participants: Bool) async throws -> ThreadDetails
    func changeThread(id: String, action: ThreadAction) async throws -> ThreadDetails
    func directMessage(userIDs: [String], encrypted: Bool) async throws -> Channel
    func dmMemberships() async throws -> [ChannelMembership]
    func joinChannel(id: String) async throws
}

struct CachedWorkspace: Sendable {
    let channels: [Channel]
    let people: [Person]
    let readStates: [ChannelReadState]
    var pins: ChannelPins? = nil
    var themeTopics: ThemeTopicRegistry? = nil
}

extension ChatClient {
    func observeLinkedMessages(channelID: String, demand: LinkedMessageDemand, receive: @escaping @MainActor (String, Message?) -> Void) async throws {
        try await observeMessageFeed(channelID: channelID, request: MessageFeedRequest(limit: 0)) { snapshot in
            if let rows = snapshot.messages {
                for id in demand.ids { receive(id, rows.first { $0.id == id }) }
            }
        }
    }
    func channelPins() async throws -> ChannelPins { try await channelPins(allowOfflineFallback: true) }
    func readState(channelID: String) async throws -> ChannelReadState {
        try await readState(channelID: channelID, allowCached: true, boundary: false)
    }
    func readState(channelID: String, allowCached: Bool) async throws -> ChannelReadState {
        try await readState(channelID: channelID, allowCached: allowCached, boundary: false)
    }
    func readStates() async throws -> [ChannelReadState] {
        try await readStates(allowCached: true)
    }
    func attachmentData(_ attachment: MessageAttachment, channelID: String? = nil, reload: Bool = false) async throws -> Data {
        let url = try await attachmentURL(id: attachment.id)
        try Task.checkCancellation()
        let data = try await attachmentData(from: url)
        guard let fileID = attachment.encryptedFileID else { return data }
        guard let plaintext = EncryptedAttachmentFiles.shared.decrypt(data, id: fileID) else {
            throw ZooError.rejected(422, "この添付は復号できませんでした。")
        }
        return plaintext
    }
    func attachmentPreviewImage(_ attachment: MessageAttachment, channelID: String?, reload: Bool) async throws -> UIImage {
        try await AttachmentThumbnail.image(attachmentData(attachment, channelID: channelID, reload: reload))
    }
    func peopleSnapshot() async throws -> (people: [Person], fresh: Bool) { (try await people(), true) }
    func allPeople() async throws -> [Person] { try await people() }
    func directorySnapshot() async throws -> (people: [Person], fresh: Bool) { (try await allPeople(), true) }
    func cachedDirectory() async throws -> [Person]? { nil }
    func cachedWorkspace() async throws -> CachedWorkspace? { nil }
    func cachedPeople() async throws -> [Person]? { nil }
    func cachedThemeTopics() async throws -> ThemeTopicRegistry? { nil }
    func attachmentFile(_ attachment: MessageAttachment, channelID: String?) async throws -> AttachmentFile {
        try await AttachmentFile.write(attachmentData(attachment, channelID: channelID, reload: false),
                                       pathExtension: attachment.temporaryPathExtension)
    }
    func observeMessageFeed(channelID: String, request: MessageFeedRequest, receive: @MainActor (MessageFeedSnapshot) -> Void) async throws {
        try await observeMessages(channelID: channelID) { receive(MessageFeedSnapshot(messages: $0)) }
    }
}

extension ChatClient {
    func createChannel(id: String, name: String, description: String, isPrivate: Bool) async throws -> Channel {
        try await createChannel(id: id, name: name, description: description, isPrivate: isPrivate, encrypted: false)
    }

    func directMessage(userIDs: [String]) async throws -> Channel {
        try await directMessage(userIDs: userIDs, encrypted: false)
    }
}

extension ChatClient {
    /// ETag を扱わない実装（プレビューなど）は、毎回全件を返す。
    func emojiCatalog(ifNoneMatch etag: String?) async throws -> EmojiCatalogResponse? {
        EmojiCatalogResponse(emojis: try await emojis(), etag: nil)
    }
}
