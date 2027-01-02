#if DEBUG
import Foundation
import ZooCrypto
import Observation

@Observable @MainActor
final class PreviewTestControl {
    static let shared = PreviewTestControl()
    var incomingReleased = false
    var incomingDelivered = false
    var waitingForHistory = false
    var openedURL: String?
    /// アプリの部品の操作で送った本文（`PreviewAppInvoke.swift`）。
    var invocations: [String] = []
    var surfaces: [AppSurface] = []
    static var typingVisible = true
    private static var historyWaiters: [UUID: AsyncStream<Void>.Continuation] = [:]

    static func waitForHistory() async {
        let id = UUID()
        let pending = AsyncStream<Void>.makeStream()
        historyWaiters[id] = pending.continuation
        shared.waitingForHistory = true
        defer {
            historyWaiters[id] = nil
            shared.waitingForHistory = !historyWaiters.isEmpty
            pending.continuation.finish()
        }
        for await _ in pending.stream { break }
    }

    static func releaseHistory() {
        for continuation in historyWaiters.values { continuation.yield(()); continuation.finish() }
    }
}


@MainActor
final class PreviewChatClient: ChatClient {
    private var typingStartedAt: [String: ContinuousClock.Instant] = [:]
    private var directoryRequests = 0
    private var keywords = [
        NotificationKeyword(word: "勉強会", inAppOnly: false),
        NotificationKeyword(word: "リリース", inAppOnly: true),
    ]

    func notificationKeywords(_ change: NotificationKeywordChange?) async throws -> [NotificationKeyword] {
        switch change {
        case .add(let entry):
            if entry.issue(in: keywords) == nil { keywords.append(entry) }
        case .setDelivery(let entry):
            guard let index = keywords.firstIndex(where: { $0.id == entry.id }) else { throw ZooError.invalidResponse }
            keywords[index] = entry
        case .remove(let word): keywords.removeAll { $0.id == Data(word.utf8) }
        case nil: break
        }
        return keywords
    }

    func typingUsers(channelID: String, parentID: String?) async throws -> [TypingUser] {
        guard channelID == Self.channelID else { return [] }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-typing-transition") {
            guard let parentID else { return [] }
            let start = typingStartedAt[parentID] ?? .now
            typingStartedAt[parentID] = start
            let elapsed = start.duration(to: .now)
            guard elapsed >= .seconds(2), PreviewTestControl.typingVisible else { return [] }
        } else if !ProcessInfo.processInfo.arguments.contains("--uitesting-typing") { return [] }
        let person = parentID == nil ? colleague : otherColleague
        return [TypingUser(id: person.id, display_name: person.name)]
    }

    func setTyping(channelID: String, parentID: String?, sessionID: UUID, active: Bool) async throws {}

    let serverURL = "https://ui.test.invalid"
    static let channelID = "11111111-1111-4111-8111-111111111111"
    static let messageID = "22222222-2222-4222-8222-222222222222"
    let currentUser = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")
    var previewProfile = PublicProfile(display_name: "", default_display_name: "あなた", summary: "")
    /// 本人のステータス（撮影では期限ありの状態から編集画面を開く）。保存すると名簿の本人の行に反映する。
    /// 期限は撮影日によって画像が変わらないよう、遠い将来の固定の日時にする（2099-01-01T05:30:00Z）。
    /// 変えるたびに、サーバーと同じく本人のプロフィールの版（`previewRev`）を 1 つ進める。
    var previewStatus = UserStatus(emoji: "🎧", text: "集中して作業中", expiresAt: Date(timeIntervalSince1970: 4_070_928_600)) {
        didSet { previewRev += 1 }
    }
    /// 本人のプロフィールの版（`profile_rev`）。
    var previewRev: Int64 = 1
    var previewOwnProfile: OwnProfile {
        OwnProfile(status: previewStatus, rev: presenceWithoutRev ? nil : previewRev, presence: previewManualAway ? .away : .active,
                   manualAway: previewManualAway, dndUntil: previewDndUntil, timeZone: previewTimeZone)
    }
    /// 本人のタイムゾーンの設定。撮影の `29-time-zone-manual` だけ手動にする。保存しても版は進めない（サーバーと同じ）。
    var previewTimeZone = ProcessInfo.processInfo.arguments.contains("--capture-screen=29-time-zone-manual")
        ? OwnTimeZone(name: "America/New_York", automatic: false) : OwnTimeZone(name: "Asia/Tokyo", automatic: true)
    /// 相手のタイムゾーン（`GET /api/users/{id}/profile` の `time_zone`）。さくらは東京、あおいは UTC+05:45 のカトマンズ。
    var previewMemberTimeZones = ["44444444-4444-4444-8444-444444444444": "Asia/Tokyo",
                                  "99999999-9999-4999-8999-999999999999": "Asia/Kathmandu"]
    /// テスト用：名簿（共有ユーザー・全件名簿）が返す本人の行。Shape の反映の遅れを試すときに、保存前の値と版を入れる。
    /// `nil` なら今の値を返す。
    var shapeOwnRow: OwnProfile?
    private let colleague = Person(id: "44444444-4444-4444-8444-444444444444", user_name: "sakura", display_name: "さくら", avatar_url: "https://ui.test.invalid/stamp.png",
                                   status_text: "昼休み", status_emoji: "🍱", status_expires_at: "2099-01-01 03:00:00+00")
    private let otherColleague = Person(id: "99999999-9999-4999-8999-999999999999", user_name: "aoi", display_name: "あおい",
                                        status_text: "在宅勤務", status_emoji: ":sakura:")
    /// 相手の在席（撮影では、さくらがアクティブ、あおいが離席中）。
    var previewPresences: [String: Presence] = ["44444444-4444-4444-8444-444444444444": .active,
                                                "99999999-9999-4999-8999-999999999999": .away]
    /// 本人の手動の離席と、通知の一時停止の期限。
    var previewManualAway = false
    /// テスト用：本人のプロフィールの API を、#1295 より前の契約（版を扱わない旧 API）として扱う。
    /// 応答に `profile_rev` を含めず、PATCH の `base_rev` は未知の項目として 400 で拒否する。
    var presenceWithoutRev = false
    /// テスト用：在席・通知の一時停止だけの保存でも版を進める（#1295 の契約。既定）。
    /// `false` は、それらの保存で `base_rev` を確かめるが版を進めない API（#1295 の初期の版）として扱う。
    var presenceBumpsRev = true
    var previewDndUntil: Date?
    /// テスト用：送った heartbeat の残り秒数と、照会した相手（送った順）。
    var previewHeartbeats: [Int] = []
    var previewPresenceQueries: [[PresenceTarget]] = []
    /// 共有ユーザーに本人を含めるか（所属 0 件の本人を試すときは `false`）。
    var listsCurrentUser = true
    /// アカウントの絵文字の一覧（空の一覧を試すときに変える）。
    var previewEmojiAccounts = [EmojiAccount(username: "sakura", display_name: "さくら", avatar_url: "https://ui.test.invalid/stamp.png"),
                                EmojiAccount(username: "zoo", display_name: "動物園", avatar_url: nil)]
    private var previewPeople: [Person] {
        [currentUser.applying(UserStatusRow(shapeOwnRow ?? previewOwnProfile)), colleague, otherColleague]
    }
    /// テスト用：受けた取得の種類（添字が受けた順番）。
    private(set) var requestLog: [String] = []
    /// テスト用：この種類の取得は、受けた順番が `heldRequests` から外されるまで応答しない。
    var heldKinds: Set<String> = []
    var heldRequests: Set<Int> = []
    /// テスト用：この種類の取得は、受けた後に失敗する（`people`・`directory`・`channels`・`ownStatus`・`memberProfile`・`updateTimeZone`）。
    var failingKinds: Set<String> = []
    /// テスト用：共有ユーザーに含めない人（全件名簿にだけいる人を試す）。
    var hiddenFromShared: Set<String> = []
    /// テスト用：共有ユーザーの取得を、保存済みの名簿の復元（`fresh == false`）として返す。
    var peopleFromCache = false

    /// 取得を記録し、止められていれば外されるまで待ってから返す。応答の内容は、取得を受けた時点の値にする。
    func respond<T: Sendable>(_ kind: String, _ value: T) async -> T {
        let index = requestLog.count
        requestLog.append(kind)
        if heldKinds.contains(kind) { heldRequests.insert(index) }
        while heldRequests.contains(index), !Task.isCancelled { try? await Task.sleep(for: .milliseconds(10)) }
        return value
    }

    func requests(_ kind: String) -> [Int] { requestLog.indices.filter { requestLog[$0] == kind } }

    func peopleSnapshot() async throws -> (people: [Person], fresh: Bool) {
        let people = previewPeople.filter { (listsCurrentUser || $0.id != currentUser.id) && !hiddenFromShared.contains($0.id) }
        let value = await respond("people", people)
        if failingKinds.contains("people") { throw ZooError.rejected(503, "") }
        return (value, !peopleFromCache)
    }

    func directorySnapshot() async throws -> (people: [Person], fresh: Bool) {
        let people = await respond("directory", previewPeople)
        if failingKinds.contains("directory") { throw ZooError.rejected(503, "") }
        return (people, true)
    }
    private static let discoverableID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    private var unjoinedPublicIDs: Set<String> = [PreviewChatClient.discoverableID]
    private var readPositions: [String: String] = [:]
    private var failedReadOnce = false
    private var failedReadSaveOnce = false
    private var pdfURLRequests = 0
    private var videoURLRequests = 0
    private var failNextPin = ProcessInfo.processInfo.arguments.contains("--uitesting-pin-failure")
    private var pins = ChannelPins(pins: ProcessInfo.processInfo.arguments.contains("--uitesting-chat-details") ? [ChannelPin(channel_id: channelID, position: 0)] : [], version: 0)
    private var memberships: [ChannelMembership] = []
    private var memberOverrides: [String: [ChannelMembership]] = [:]
    private var threadMemberships: [String: String] = [:]
    private var reopenedThreads: Set<String> = []
    private var callInvitations: [CallInvitation] = []
    private var callInvitationsChanged: AsyncStream<[CallInvitation]>.Continuation?
    private var pinsChanged: AsyncStream<Void>.Continuation?
    private var notificationLevels: [String: ChannelNotificationLevel] = [:]
    private var notificationSettingsChanged: AsyncStream<Void>.Continuation?
    private var failNextCallInvite = ProcessInfo.processInfo.arguments.contains("--uitesting-call-invite-failure")
    private var allChannels: [Channel] = [
        Channel(id: channelID, channel_name: "一般", description: "日々の話題やお知らせを共有しましょう。", is_private: false, is_dm: false),
        Channel(id: "55555555-5555-4555-8555-555555555555", channel_name: "開発", description: "ものづくりの相談はこちら。", is_private: false, is_dm: false),
        Channel(id: "77777777-7777-4777-8777-777777777777", channel_name: "暗号化", description: "暗号化された会話", is_private: true, is_dm: false, encrypted: true)
    ]
    /// 退出済みの 1 対 1 DM。一覧には出さないが、同じ相手との再開時に元の ID と暗号化状態を復元する。
    private var leftOneToOneDMs: [Channel] = []
    private var allMessages: [Message] = []
    private var readNotices: Set<String> = []
    private var inboxRefreshCount = 0
    private var followPending = true
    private var failNextSend: Bool
    private var incomingReply: (at: ContinuousClock.Instant, channelID: String, parentID: String)?

    init(failNextSend: Bool = ProcessInfo.processInfo.arguments.contains("--uitesting-send-failure")) {
        self.failNextSend = failNextSend
        allChannels[0].created_user_id = currentUser.id
        if ProcessInfo.processInfo.arguments.contains("--uitesting-incoming-call") {
            callInvitations = [CallInvitation(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa001", channel_id: Self.channelID,
                inviter_id: colleague.id, invitee_id: currentUser.id, status: "pending",
                expires_at: Date.now.addingTimeInterval(30).ISO8601Format())]
        }
        allChannels.append(Channel(id: Self.discoverableID, channel_name: "雑談", is_private: false, is_dm: false))
        if Self.showsThemeTopics {
            allChannels += Self.themeTopicChannels.map { Channel(id: $0.id, channel_name: $0.name, is_private: false, is_dm: false) }
        }
        if failNextPin {
            allChannels += (1...30).map { Channel(id: UUID().uuidString.lowercased(), channel_name: "開発\($0)", is_private: false, is_dm: false) }
        }
        let welcomeReaction = MessageReaction(id: "88888888-8888-4888-8888-888888888888", message_id: Self.messageID,
                                              user_id: colleague.id, emoji: "👍")
        allMessages = [
            Message(id: Self.messageID, user_id: colleague.id, channel_id: Self.channelID,
                    content: "こんにちは！ Zoo の iOS 版へようこそ。", created_at: "2026-11-18T09:00:00Z",
                    display_data: MessageDisplayData(reactions: [welcomeReaction])),
            Message(id: "66666666-6666-4666-8666-666666666666", user_id: currentUser.id, channel_id: Self.channelID,
                    content: "SwiftUI で、いつもの会話がもっと身近に。", created_at: "2026-11-18T09:01:00Z",
                    display_data: MessageDisplayData(reactions: []))
        ]
        if ProcessInfo.processInfo.arguments.contains("--uitesting-mfm") {
            allMessages[0].content = "# MFMの表示\n**太字** <i>斜体</i> ~~取り消し~~ :smile: @you\n$[fg.color=ff0000 赤い文字] $[ruby 漢字 かんじ]\n$[spin.speed=2s 回転] $[jelly ぷるぷる]\n\\(x^2 + y^2 = 1\\)\n> 引用文\n[安全なリンク](https://example.com)"
            allMessages[1].content = "後ろの投稿も読めます。"
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-forwards") {
            let sourceID = "77777777-7777-4777-8777-777777777779"
            allMessages[0].content = ""
            allMessages[0].forwarded_message_ids = [sourceID]
            allMessages.append(Message(id: sourceID, user_id: colleague.id, channel_id: "55555555-5555-4555-8555-555555555555",
                                       content: "転送元の本文です。", created_at: "2026-11-17T09:00:00Z"))
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-multiple-forwards") {
            let sources = (1...6).map { index in
                Message(id: "77777777-7777-4777-8777-77777777777\(index)", user_id: colleague.id,
                        channel_id: "55555555-5555-4555-8555-555555555555",
                        content: Array(repeating: "転送元\(index)の本文です。", count: 4).joined(separator: "\n"),
                        created_at: "2026-11-17T09:00:00Z")
            }
            allMessages[0].content = ""
            allMessages[0].forwarded_message_ids = sources.map(\.id)
            allMessages.append(contentsOf: sources)
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-mfm-interactions") {
            let target = serverURL + "/channels/55555555-5555-4555-8555-555555555555"
            allMessages[0].content = "# 画像のぼかし\n$[blur :sakura:]\n# 画像リンク\n$[position.x=2 [:sakura:](\(target))]\n# ルビリンク\n$[ruby [漢字](\(target)) かんじ]"
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-mfm-text-link") {
            allMessages[0].content = "# 移動したリンク\n$[position.x=2 [a](https://ui.test.invalid/channels/55555555-5555-4555-8555-555555555555)]"
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-mfm-centered-link") {
            allMessages[0].content = "<center>[中央リンク](https://ui.test.invalid/channels/55555555-5555-4555-8555-555555555555)</center>"
        }

        if ProcessInfo.processInfo.arguments.contains("--uitesting-mfm-plain-link") {
            allMessages[0].content = serverURL + "/channels/55555555-5555-4555-8555-555555555555"
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-link-previews") {
            let channel = "55555555-5555-4555-8555-555555555555"
            let linked = "66666666-6666-4666-8666-666666666666"
            allMessages[0].content = "https://example.test/doc\n\(serverURL)/channels/\(channel)\n\(serverURL)/channels/\(channel)?message=\(linked)"
            allMessages.append(Message(id: linked, user_id: colleague.id, channel_id: channel,
                                       content: "明日の作業の手順をまとめました。", created_at: "2026-11-29T00:00:00Z"))
            if ProcessInfo.processInfo.arguments.contains("--uitesting-manual-previews") {
                // 復号後の表示用メッセージと同じく、暗号文の印と表示用本文を併せて持たせる。
                allMessages[0].ciphertext = CiphertextText("{}")
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-message-target") {
            let reply = ProcessInfo.processInfo.arguments.contains("--uitesting-message-target-thread")
            let replyID = "77777777-7777-4777-8777-777777777777"
            let destination = reply ? "thread=\(Self.messageID)&message=\(replyID)" : "message=66666666-6666-4666-8666-666666666666"
            allMessages[0].content = "[投稿へ移動](\(serverURL)/channels/\(Self.channelID)?\(destination))"
            allMessages[1].content = "リンク先のメッセージ"
            if reply {
                allMessages.append(Message(id: replyID, user_id: colleague.id, channel_id: Self.channelID,
                                           content: "リンク先の返信", created_at: "2026-11-18T09:02:00Z", parent_id: Self.messageID))
            }
        }

        if ProcessInfo.processInfo.arguments.contains("--uitesting-e2ee") {
            // 暗号化チャンネル：鍵がまだ届いていない暗号文の行と、平文の行（表示しない）。
            let encryptedID = "77777777-7777-4777-8777-777777777777"
            allMessages += [
                // 暗号化に切り替える前の平文（印なし）、鍵がまだ届いていない暗号文、暗号化したメッセージより後ろの平文（警告）、
                // 暗号文がないのに `epoch` がある行（表示しない）。
                Message(id: "77777777-7777-4777-8777-777777777700", user_id: colleague.id, channel_id: encryptedID,
                        content: "これは暗号化に切り替える前の平文です", created_at: "2026-11-18T09:01:00Z"),
                Message(id: "77777777-7777-4777-8777-777777777701", user_id: colleague.id, channel_id: encryptedID, content: "",
                        created_at: "2026-11-18T09:02:00Z", ciphertext: CiphertextText("{}"), epoch: ShapeInteger(1), revision: ShapeInteger(0)),
                Message(id: "77777777-7777-4777-8777-777777777702", user_id: colleague.id, channel_id: encryptedID,
                        content: "これは暗号化したあとに紛れた平文です", created_at: "2026-11-18T09:03:00Z"),
                Message(id: "77777777-7777-4777-8777-777777777703", user_id: colleague.id, channel_id: encryptedID,
                        content: "暗号文がないのに epoch がある行", created_at: "2026-11-18T09:04:00Z", epoch: ShapeInteger(1))
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-wrapped-reactions") {
            allMessages[0].display_data?.reactions = ["👍", "❤️", "🎉", "👏", "🙌", "😂", "🙏", "👀", "😊", "🔥", "💯", "✨"].map { emoji in
                MessageReaction(id: UUID().uuidString.lowercased(), message_id: Self.messageID, user_id: colleague.id, emoji: emoji)
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-chat-details") {
            allMessages[0].content = "@you さん、@sakura と確認しましょう。"
            allMessages[0].display_data?.attachments = [MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01", file_name: "さくら.png", content_type: "image/png")]
            allMessages[1].created_at = "2026-11-19T09:01:00Z"
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-tall-image") || ProcessInfo.processInfo.arguments.contains("--uitesting-wide-image") {
            let wide = ProcessInfo.processInfo.arguments.contains("--uitesting-wide-image")
            allMessages[0].display_data?.attachments = [MessageAttachment(id: wide ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa06" : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04",
                file_name: wide ? "横長画像.png" : "縦長画像.png", content_type: "image/png",
                width: wide ? 1600 : 240, height: wide ? 400 : 1600,
                is_sensitive: ProcessInfo.processInfo.arguments.contains("--uitesting-sensitive-image"),
                blurhash: Self.previewBlurHash)]
            if ProcessInfo.processInfo.arguments.contains("--uitesting-sensitive-image") { allMessages[0].content = "" }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-multiple-images") {
            allMessages[0].content = ""
            allMessages[0].display_data?.attachments = [
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01", file_name: "さくら.png", content_type: "image/png"),
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03", file_name: "確認資料.pdf", content_type: "application/pdf"),
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04", file_name: "縦長画像.png", content_type: "image/png", width: 240, height: 1600),
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa06", file_name: "横長画像.png", content_type: "image/png", width: 1600, height: 400),
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05", file_name: "センシティブ画像.png", content_type: "image/png", is_sensitive: true)
            ]
            if ProcessInfo.processInfo.arguments.contains("--uitesting-short-image-gallery") {
                let images = allMessages[0].display_data?.attachments.filter(\.isImage) ?? []
                allMessages[0].display_data?.attachments = Array(images.prefix(2))
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-video") {
            allMessages[0].display_data?.attachments = [MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02", file_name: "確認用.mp4", content_type: "video/mp4",
                is_sensitive: ProcessInfo.processInfo.arguments.contains("--uitesting-sensitive-video"))]
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-pdf") || ProcessInfo.processInfo.arguments.contains("--capture-screen=15-pdf-navigation") {
            allMessages[0].display_data?.attachments = [MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03",
                file_name: "確認資料.pdf", content_type: "application/pdf",
                is_sensitive: ProcessInfo.processInfo.arguments.contains("--uitesting-sensitive-pdf"))]
        }
        if ProcessInfo.processInfo.arguments.contains("--capture-screen=11-unsupported-media") {
            allMessages[0].display_data?.attachments = [
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa08", file_name: "図面.svg",
                                  content_type: "image/svg+xml"),
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09", file_name: "映像.webm",
                                  content_type: "video/webm")
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--capture-screen=10-attachment-size") {
            allMessages[0].display_data?.attachments = [
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07", file_name: "確認用.csv",
                                  content_type: "text/csv", file_size: 1_500_000)
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--capture-screen=12-blocked-attachment") {
            allMessages[0].display_data?.attachments = [
                MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa08", file_name: "確認用.exe",
                                  content_type: "application/octet-stream", encryptedFileID: "preview-blocked", encryptedBlocked: true)
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--capture-screen=13-encrypted-video"),
           let url = Bundle.main.url(forResource: "PreviewVideo", withExtension: "mp4"),
           let data = try? Data(contentsOf: url) {
            let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02"
            let encrypted = encryptAttachment(plaintext: data)
            encryptedUploads[id] = encrypted.ciphertext
            let token = EncryptedAttachmentFiles.shared.register(id, file: encrypted.file, size: data.count)
            allMessages[0].display_data?.attachments = [
                MessageAttachment(id: id, file_name: "確認用.mp4", content_type: "video/mp4", encryptedFileID: token)
            ]
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-document") {
            allMessages[0].display_data?.attachments = [MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07",
                file_name: "確認用.csv", content_type: "text/csv")]
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-app-cards") {
            // 本文が空で添付のあるカードの投稿（Webhook）と、本文を隠す app_blocks・展開のある投稿（アプリ）。
            let longDescription = (1...14).map { "ビルドログの \($0) 行目です。" }.joined(separator: "\\n")
            allMessages[0].content = ""
            allMessages[0].card = #"""
            {"cards":[{"title":"ビルド失敗","description":"\#(longDescription)","url":"https://example.test/build/1","source":"CI","context":"main","badge":"failed","color":"danger","author":"CI bot",
              "fields":[{"title":"ブランチ","value":"main","short":true},{"title":"コミット","value":"abc1234","short":true,"code":true},{"title":"ログ","value":"全文を見る","url":"https://example.test/log"}]},
              {"title":"http のリンク","url":"http://insecure.test/build"}]}
            """#
            allMessages[0].display_data?.attachments = [MessageAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07",
                file_name: "確認用.csv", content_type: "text/csv")]
            allMessages[1].content = "ブロックの本文"
            allMessages[1].app_origin_id = "99999999-9999-4999-8999-999999999999"
            allMessages[1].app_blocks = .array([
                .object(["type": .string("card"), "card": .object(["title": .string("ブロックのカード"), "source": .string("Tracker"), "badge": .string("open")])]),
                .object(["type": .string("text"), "text": .string("ブロックの説明")]),
                .object(["type": .string("button"), "action_id": .string("go"), "label": .string("実行")]),
            ])
            allMessages[1].app_unfurls = .string(#"[{"app_id":"99999999-9999-4999-8999-999999999999","name":"Tracker","url":"https://example.test/issue/1","card":{"title":"展開のカード"}}]"#)
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-app-components") {
            // 本文を隠す部品（Webhook・Slack と同じく、操作先のアプリがない）と、本文と併記する部品、読めない部品。
            allMessages[0].content = "隠れる本文"
            allMessages[0].components = .string(#"""
            {"flags":32768,"components":[
              {"type":17,"accent_color":16746496,"title":"ビルド結果","subtitle":"main ブランチ","components":[
                {"type":10,"content":"**成功** しました"},
                {"type":9,"components":[{"type":10,"content":"成果物"}],"accessory":{"type":11,"media":{"url":"https://ui.test.invalid/wide.png"},"description":"サムネイル"}},
                {"type":12,"items":[{"media":{"url":"https://ui.test.invalid/wide.png"},"description":"画像1"},{"media":{"url":"https://ui.test.invalid/stamp.png"},"description":"画像2","spoiler":true}]},
                {"type":14,"divider":true,"spacing":1},
                {"type":13,"file":{"url":"attachment://report.pdf"},"name":"report.pdf"},
                {"type":1,"components":[
                  {"type":2,"style":5,"label":"ドキュメント","url":"https://example.test/docs"},
                  {"type":2,"style":1,"label":"実行","custom_id":"run"}]},
                {"type":1009,"header":true,"page_size":2,"caption":"結果表","rows":[
                  [{"text":"<plain>名前</plain>"},{"text":"点数"}],[{"text":"A","number":3},{"text":"3","number":3}],
                  [{"text":"B","number":1},{"text":"1","number":1}],[{"text":"C","number":2},{"text":"2","number":2}]]},
                {"type":1010,"level":"warning","content":"注意してください"},
                {"type":1013,"chart_type":"bar","title":"件数","categories":["月","火"],"series":[{"name":"成功","data":[{"label":"月","value":3},{"label":"火","value":5}]}]}
              ]}]}
            """#)
            allMessages[0].app_attachments = .string(#"[{"id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01","name":"report.pdf"}]"#)
            allMessages[1].content = "併記の本文"
            allMessages[1].components = .string(#"{"flags":0,"components":[{"type":10,"content":"併記の部品"}]}"#)
            allMessages[1].app_unfurls = .string(#"[{"app_id":"99999999-9999-4999-8999-999999999999","name":"Tracker","url":"https://example.test/issue/1","components":{"flags":32768,"components":[{"type":10,"content":"展開の部品"}]}}]"#)
            allMessages.append(Message(id: "66666666-6666-4666-8666-666666666667", user_id: colleague.id, channel_id: Self.channelID,
                                       content: "読めない部品の本文", created_at: "2026-11-18T09:02:00Z", components: .string("{}")))
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-app-actions") {
            // 操作先のアプリ（app_origin_id）がある部品。押す・確認・選ぶ・入力して送信・モーダル・失敗・展開の詳細を試す。
            let app = "99999999-9999-4999-8999-999999999999"
            allMessages[0].content = ""
            allMessages[0].app_origin_id = app
            allMessages[0].components = .string(#"""
            {"flags":32768,"components":[
              {"type":1,"components":[
                {"type":2,"style":1,"label":"実行","custom_id":"run","value":"v1"},
                {"type":2,"style":4,"label":"削除","custom_id":"remove","confirm":{"title":"削除しますか？","text":"元に戻せません","confirm":"削除する","deny":"やめる","style":"danger"}},
                {"type":2,"style":2,"label":"モーダル","custom_id":"modal"},
                {"type":2,"style":2,"label":"失敗","custom_id":"fail"}]},
              {"type":18,"label":"お名前","component":{"type":4,"custom_id":"name","placeholder":"名前を入力"}},
              {"type":18,"label":"種類","component":{"type":3,"custom_id":"pick","placeholder":"種類を選ぶ","options":[{"label":"Aさん","value":"a"},{"label":"Bさん","value":"b"}]}}
            ]}
            """#)
            allMessages[1].app_origin_id = app
            allMessages[1].app_unfurls = .string(#"[{"app_id":"\#(app)","name":"Tracker","url":"https://example.test/issue/1","card":{"title":"展開のカード"}}]"#)
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-thread-directory") {
            allMessages.append(Message(id: "77777777-7777-4777-8777-777777777777", user_id: currentUser.id,
                                       channel_id: Self.channelID, content: "参加中のスレッドです",
                                       created_at: "2026-11-18T09:02:00Z", parent_id: Self.messageID))
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-long-thread") || ProcessInfo.processInfo.arguments.contains("--uitesting-short-thread") {
            let count = ProcessInfo.processInfo.arguments.contains("--uitesting-short-thread") ? 4
                : ProcessInfo.processInfo.arguments.contains("--uitesting-paged-history") ? 60 : 30
            allMessages += (1...count).map { index in
                Message(id: "preview-thread-reply-\(index)",
                        user_id: [colleague.id, currentUser.id, otherColleague.id][index % 3],
                        channel_id: Self.channelID, content: "スレッドの返信 \(index)",
                        created_at: Date(timeIntervalSince1970: 1_795_000_000 + Double(index)).ISO8601Format(),
                        parent_id: Self.messageID, display_data: MessageDisplayData(reactions: []))
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-long-history") {
            allMessages = (1...60).map { index in
                Message(id: UUID().uuidString.lowercased(), user_id: colleague.id, channel_id: Self.channelID,
                        content: "履歴 \(index)", created_at: Date(timeIntervalSince1970: 1_795_000_000 + Double(index)).ISO8601Format(),
                        display_data: MessageDisplayData(reactions: []))
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-paged-history") {
            for index in allMessages.indices where allMessages[index].parent_id == nil {
                let id = allMessages[index].id
                let count = allMessages.filter { $0.parent_id == id }.count
                if allMessages[index].display_data == nil { allMessages[index].display_data = MessageDisplayData() }
                allMessages[index].display_data?.reply_count = count
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-retained-messages"), !allMessages.isEmpty {
            allMessages[allMessages.count - 1].display_data?.attachments = [MessageAttachment(
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03", file_name: "確認資料.pdf", content_type: "application/pdf", is_sensitive: true)]
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-varied-history") {
            for index in allMessages.indices.dropLast() {
                let lines = index % 12 == 6 ? 40 : index % 6
                allMessages[index].content += String(repeating: "\n@you @sakura 高さの異なるメッセージのスクロール確認", count: lines)
            }
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-channel-preview") {
            let rootID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1"
            allMessages.append(Message(id: rootID, user_id: colleague.id, channel_id: Self.discoverableID,
                                       content: "今週末の予定を教えてください。", created_at: "2026-11-18T10:00:00Z",
                                       display_data: MessageDisplayData(reply_count: 1)))
            allMessages.append(Message(id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", user_id: otherColleague.id,
                                       channel_id: Self.discoverableID, content: "動物園に行きます。", created_at: "2026-11-18T10:01:00Z",
                                       parent_id: rootID))
        }
    }

    func observeAttachments(channelID: String, receive: @MainActor ([MessageAttachment]?) -> Void) async throws {
        receive([])
        try await Task.sleep(for: .seconds(86_400))
    }

    func runShortcutPreview(in workspace: WorkspaceStore) {
        let send = ProcessInfo.processInfo.arguments.contains("--uitesting-shortcut-send")
        let call = ProcessInfo.processInfo.arguments.contains("--uitesting-shortcut-call")
        guard send || call else { return }
        Task {
            do {
                let actions = ShortcutActions(workspace: workspace)
                guard let target = try await actions.recipients().first(where: { $0.personID == colleague.id }) else {
                    throw ZooError.invalidResponse
                }
                if send { try await actions.send("ショートカットからの送信", to: target) }
                else { try await actions.call(target) }
            } catch { workspace.report(error) }
        }
    }
    func activeCalls() async throws -> [ActiveCallSummary] {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-unjoined-active-call") {
            return [ActiveCallSummary(channel_id: Self.channelID, participant_count: 2),
                    ActiveCallSummary(channel_id: Self.discoverableID, participant_count: 3)]
        }
        return ProcessInfo.processInfo.arguments.contains("--uitesting-active-calls")
            ? [ActiveCallSummary(channel_id: Self.channelID, participant_count: 2)] : []
    }
    func observeCall(channelID: String, sessionID: String, receive: @MainActor (CallEvent) async throws -> Void) async throws {
        guard ProcessInfo.processInfo.arguments.contains("--uitesting-call") else {
            throw ZooError.rejected(503, "プレビューでは実際の通話を開始しません。")
        }
        let participant = CallParticipant(session_id: sessionID, user_id: currentUser.id,
                                          user_name: currentUser.user_name, display_name: currentUser.name, is_muted: false)
        try await receive(.room(CallRoom(participants: [participant], max_participants: 6, ice_servers: [])))
        try await Task.sleep(for: .seconds(86_400))
    }
    func callCommand(channelID: String, action: String, body: [String: JSONValue]) async throws {
        if action == "leave" {
            callInvitations.removeAll { $0.channel_id == channelID }
            callInvitationsChanged?.yield(callInvitations)
        }
    }
    func observeCallInvitations(receive: @MainActor ([CallInvitation]) -> Void) async throws {
        let (stream, continuation) = AsyncStream<[CallInvitation]>.makeStream(bufferingPolicy: .bufferingNewest(1))
        callInvitationsChanged = continuation
        defer { continuation.finish(); callInvitationsChanged = nil }
        receive(callInvitations)
        for await invitations in stream { receive(invitations) }
    }
    func answerCallInvitation(id: String, accept: Bool) async throws {
        callInvitations.removeAll { $0.id == id }
        callInvitationsChanged?.yield(callInvitations)
    }
    func isCallInvitationPending(id: String) async throws -> Bool {
        callInvitations.contains { $0.id == id && $0.status == "pending" }
    }
    func inviteToCall(channelID: String, userIDs: [String]) async throws -> [CreatedCallInvitation] {
        if failNextCallInvite {
            failNextCallInvite = false
            throw URLError(.notConnectedToInternet)
        }
        let created = userIDs.map { id in
            CallInvitation(id: UUID().uuidString.lowercased(), channel_id: channelID, inviter_id: currentUser.id,
                           invitee_id: id, status: "pending", expires_at: Date.now.addingTimeInterval(30).ISO8601Format())
        }
        callInvitations += created
        callInvitationsChanged?.yield(callInvitations)
        return created.map { CreatedCallInvitation(id: $0.id, invitee_id: $0.invitee_id) }
    }
    func cancelCallInvitation(id: String) async throws {
        callInvitations.removeAll { $0.id == id }
        callInvitationsChanged?.yield(callInvitations)
    }

    func channelPins(allowOfflineFallback: Bool) async throws -> ChannelPins {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-pins-loading") {
            try await Task.sleep(for: .seconds(86_400))
        }
        return pins
    }
    func observeChannelPinChanges(receive: @MainActor () -> Void) async throws {
        let changes = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        pinsChanged = changes.continuation
        defer { changes.continuation.finish(); pinsChanged = nil }
        receive()
        for await _ in changes.stream {
            try Task.checkCancellation()
            receive()
        }
        throw CancellationError()
    }
    func setChannelPinned(id: String, pinned: Bool, expectedVersion: Int64) async throws -> ChannelPins {
        if failNextPin {
            failNextPin = false
            throw URLError(.notConnectedToInternet)
        }
        guard expectedVersion == pins.version else { throw ZooError.rejected(409, "ピン留めが変更されました。") }
        var rows = pins.pins.filter { $0.channel_id != id }
        if pinned { rows.append(ChannelPin(channel_id: id, position: (rows.map(\.position).max() ?? -1) + 1)) }
        pins = ChannelPins(pins: rows, version: pins.version + 1)
        pinsChanged?.yield(())
        return pins
    }
    func members(channelID: String) async throws -> [ChannelMembership] {
        if let members = memberOverrides[channelID] { return members }
        // このプレビューで作った DM（自分だけのメモを含む）は、作成時のメンバーをそのまま返す。
        let created = memberships.filter { $0.channel_id == channelID }
        if !created.isEmpty, allChannels.contains(where: { $0.id == channelID && $0.is_dm }) { return created }
        let people = ProcessInfo.processInfo.arguments.contains("--uitesting-member-management")
            ? [currentUser, colleague] : try await people()
        return people.filter { !unjoinedPublicIDs.contains(channelID) || $0.id != currentUser.id }
            .map { ChannelMembership(channel_id: channelID, user_id: $0.id) }
    }
    func channelNotificationSettings(id: String) async throws -> ChannelNotificationSettings {
        ChannelNotificationSettings(level: notificationLevels[id] ?? .mentions)
    }
    func setChannelNotificationSettings(id: String, level: ChannelNotificationLevel) async throws -> Envelope<ChannelNotificationSettings> {
        notificationLevels[id] = level
        notificationSettingsChanged?.yield(())
        return Envelope(data: ChannelNotificationSettings(level: level), txid: nil)
    }
    func observeChannelNotificationSettings(receive: @MainActor (ChannelNotificationSnapshot) -> Void) async throws {
        let changes = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        notificationSettingsChanged = changes.continuation
        defer { changes.continuation.finish(); notificationSettingsChanged = nil }
        func publish(fresh: Bool = false) {
            receive(ChannelNotificationSnapshot(rows: notificationLevels.map {
                ChannelNotificationSetting(user_id: currentUser.id, channel_id: $0.key, notification_level: $0.value)
            }, freshSnapshot: fresh))
        }
        publish(fresh: true)
        for await _ in changes.stream {
            try Task.checkCancellation()
            publish()
        }
        throw CancellationError()
    }
    func readState(channelID: String, allowCached: Bool, boundary: Bool) async throws -> ChannelReadState {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-read-retry"), !failedReadOnce {
            failedReadOnce = true
            throw URLError(.notConnectedToInternet)
        }
        return previewReadState(channelID)
    }
    private func previewReadState(_ channelID: String) -> ChannelReadState {
        let unread = channelID == Self.channelID || (Self.showsThemeTopics && Self.themeTopicUnreadIDs.contains(channelID))
        return ChannelReadState(channel_id: channelID, has_unread: unread && readPositions[channelID] == nil,
                                last_read_at: readPositions[channelID])
    }

    /// テーマトピック（カテゴリ）のフォルダを確認する固定データ。
    static var showsThemeTopics: Bool {
        ProcessInfo.processInfo.arguments.contains("--uitesting-theme-topics")
            || ProcessInfo.processInfo.arguments.contains("--capture-screen=17-channels-theme-topics")
    }
    static let themeTopicChannels: [(id: String, name: String)] = [
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01", "開発-ios"),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02", "開発-android"),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03", "開発-web"),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04", "広報-告知"),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb05", "広報-sns"),
    ]
    static let themeTopicUnreadIDs: Set<String> = ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04"]

    func themeTopics() async throws -> ThemeTopicRegistry {
        ThemeTopicRegistry(topics: Self.showsThemeTopics
            ? [ThemeTopic(prefix: "開発-", name: "開発部"), ThemeTopic(prefix: "広報-", name: "広報")] : [])
    }
    /// UI テスト用の BlurHash。実際の画像とは無関係で、枠の表示確認にだけ使う。
    static let previewBlurHash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj"

    func attachmentData(from url: URL) async throws -> Data {
        // 読み込み中の枠を確認するため、画像だけ完了させない（キャンセルで終了する）。
        if ProcessInfo.processInfo.arguments.contains("--uitesting-slow-image"), url.pathExtension == "png" {
            try await Task.sleep(for: .seconds(3600))
        }
        if url.host == "ui.test.invalid", url.path.hasPrefix("/encrypted/") {
            guard let data = encryptedUploads[url.lastPathComponent] else { throw ZooError.invalidResponse }
            return data
        }
        if url == Bundle.main.url(forResource: "PreviewVideo", withExtension: "mp4") { return try Data(contentsOf: url) }
        if url.host == "ui.test.invalid", let image = PreviewImage.data(for: url.path) { return image }
        if url.host == "ui.test.invalid", url.path == "/preview.csv" { return Data("名前,件数\n動物園,3\n".utf8) }
        guard url.host == "ui.test.invalid", ["/preview.pdf", "/invalid.pdf"].contains(url.path) else {
            throw ZooError.invalidResponse
        }
        return url.path == "/invalid.pdf" ? Data("破損したPDF".utf8) : PreviewPDF.data
    }

    func appFileURL(id: String) async throws -> URL {
        guard let url = URL(string: "https://ui.test.invalid/app-files/" + id) else { throw ZooError.invalidResponse }
        return url
    }

    func attachmentURL(id: String) async throws -> URL {
        if id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07" { return URL(string: serverURL + "/preview.csv")! }
        if encryptedUploads[id] != nil { return URL(string: serverURL + "/encrypted/" + id)! }
        if id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa06" { return URL(string: serverURL + "/wide.png")! }
        if id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04" { return URL(string: serverURL + "/tall.png")! }
        if id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03" {
            pdfURLRequests += 1
            if ProcessInfo.processInfo.arguments.contains("--uitesting-retained-messages"), pdfURLRequests > 1 {
                throw ZooError.rejected(500, "保持した添付が再読み込みされました。")
            }
            let failing = ProcessInfo.processInfo.arguments.contains("--uitesting-pdf-failure") && pdfURLRequests == 2
            return URL(string: serverURL + (failing ? "/invalid.pdf" : "/preview.pdf"))!
        }
        if id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02" {
            videoURLRequests += 1
            if ProcessInfo.processInfo.arguments.contains("--uitesting-video-failure"), videoURLRequests == 2 {
                throw ZooError.rejected(500, "動画の読み込みを再試行してください。")
            }
            // 実際のAVPlayerを、外部通信も実ユーザーの動画も使わずに検証する。
            guard let file = Bundle.main.url(forResource: "PreviewVideo", withExtension: "mp4") else {
                throw ZooError.invalidResponse
            }
            return file
        }
        return URL(string: serverURL + "/stamp.png")!
    }

    func channels() async throws -> [Channel] {
        if failingKinds.contains("channels") { throw ZooError.rejected(503, "") }
        directoryRequests += 1
        let retry = ProcessInfo.processInfo.arguments.contains("--uitesting-directory-retry")
        if ProcessInfo.processInfo.arguments.contains("--uitesting-directory-error") || (retry && directoryRequests == 1) {
            throw ZooError.rejected(503, "チャンネルを取得できませんでした。")
        }
        if ProcessInfo.processInfo.arguments.contains("--uitesting-directory-loading") || retry {
            try await Task.sleep(for: .seconds(86_400))
        }
        return allChannels
    }
    func cachedWorkspace() async throws -> CachedWorkspace? {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-directory-cache-loading") {
            try await Task.sleep(for: .seconds(86_400))
        }
        return nil
    }
    func joinedThreads(before: String?, through: String?) async throws -> ChannelThreadPage {
        let replies = Dictionary(grouping: allMessages.filter { $0.parent_id != nil && $0.deleted_at == nil }, by: \.parent_id)
        let rows = allMessages.compactMap { message -> ChannelThreadSummary? in
            guard message.parent_id == nil, message.deleted_at == nil, let children = replies[message.id],
                  allChannels.contains(where: { $0.id == message.channel_id && !$0.is_dm }),
                  threadMemberships[message.id] != "left",
                  threadMemberships[message.id] == "joined" || message.user_id == currentUser.id || children.contains(where: { $0.user_id == currentUser.id }) else { return nil }
            return ChannelThreadSummary(id: message.id, channel_id: message.channel_id, content: message.content,
                                        thread_archive_at: nil, reply_count: children.count)
        }
        return ChannelThreadPage(items: rows, next_cursor: nil)
    }
    func search(q: String, type: GlobalSearchKind, cursor: String?, limit: Int, filters: SearchRequestFilters) async throws -> SearchPage {
        try await previewSearch(q: q, type: type, cursor: cursor)
    }
    func channel(id: String) async throws -> Channel {
        guard let value = allChannels.first(where: { $0.id == id }) else { throw ZooError.rejected(404, "チャンネルがありません。") }
        return value
    }
    func people() async throws -> [Person] { previewPeople }
    func person(id: String) async throws -> Person {
        guard var person = previewPeople.first(where: { $0.id == id }) else { throw ZooError.rejected(404, "ユーザーがいません。") }
        // サーバーと同じく、個別の取得（`GET /api/users/{id}`）はステータスを返さない。
        person.status_text = ""
        person.status_emoji = ""
        person.status_expires_at = nil
        person.profile_rev = nil
        return person
    }
    func memberProfile(id: String) async throws -> MemberProfile {
        let person = await respond("memberProfile", previewPeople.first { $0.id == id })
        if failingKinds.contains("memberProfile") { throw ZooError.rejected(503, "") }
        guard let person else { throw ZooError.rejected(404, "ユーザーがいません。") }
        return MemberProfile(id: person.id, status_text: person.status_text, status_emoji: person.status_emoji,
                             status_expires_at: person.status_expires_at, time_zone: previewMemberTimeZones[person.id])
    }
    func readStates(allowCached: Bool) async throws -> [ChannelReadState] {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-directory-read-error") {
            throw ZooError.rejected(503, "参加状態を取得できませんでした。")
        }
        return allChannels.filter { !unjoinedPublicIDs.contains($0.id) && $0.archive_at == nil }
            .map { previewReadState($0.id) }
    }
    func emojis() async throws -> [WorkspaceEmoji] {
        await respond("emojis", [WorkspaceEmoji(name: "sakura", url: "https://ui.test.invalid/stamp.png", category: "動物園", aliases: ["hana"])])
    }

    func emojiAccounts() async throws -> [EmojiAccount] {
        await respond("emojiAccounts", previewEmojiAccounts)
    }

    func observeReactions(channelID: String, receive: @MainActor ([MessageReaction]?) -> Void) async throws {
        while !Task.isCancelled {
            receive(allMessages.filter { $0.channel_id == channelID }.flatMap { $0.display_data?.reactions ?? [] })
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    func addReaction(messageID: String, emoji: String) async throws -> MessageReaction {
        guard let index = allMessages.firstIndex(where: { $0.id == messageID }) else { throw ZooError.invalidResponse }
        var reactions = allMessages[index].display_data?.reactions ?? []
        if let existing = reactions.first(where: { $0.user_id == currentUser.id && $0.emoji == emoji }) { return existing }
        let row = MessageReaction(id: UUID().uuidString.lowercased(), message_id: messageID, user_id: currentUser.id, emoji: emoji)
        reactions.append(row)
        if allMessages[index].display_data == nil { allMessages[index].display_data = MessageDisplayData() }
        allMessages[index].display_data?.reactions = reactions
        return row
    }

    func removeReaction(messageID: String, emoji: String) async throws {
        guard let index = allMessages.firstIndex(where: { $0.id == messageID }) else { throw ZooError.invalidResponse }
        allMessages[index].display_data?.reactions?.removeAll { $0.user_id == currentUser.id && $0.emoji == emoji }
    }

    private var historyLimits: [String: Int] = [:]

    func resolveForwards(_ ids: [String]) async throws -> [String: ForwardResolution] {
        var items: [String: ForwardResolution] = [:]
        for id in ids {
            guard let message = allMessages.first(where: { $0.id == id }),
                  let channel = allChannels.first(where: { $0.id == message.channel_id && $0.deleted_at == nil }),
                  channel.encrypted != true else { items[id] = .unavailable; continue }
            items[id] = message.deleted_at == nil
                ? .message(ForwardSource(message: message, channelLabel: MessageLinks.channelLabel(channel),
                                         hasForwards: message.forwarded_message_ids?.isEmpty == false))
                : .deleted
        }
        return items
    }

    func observeLinkedMessages(channelID: String, demand: LinkedMessageDemand, receive: @escaping @MainActor (String, Message?) -> Void) async throws {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-delayed-link-previews") {
            await PreviewTestControl.waitForHistory()
            try Task.checkCancellation()
        }
        for await id in demand.stream { receive(id, allMessages.first { $0.id == id && $0.channel_id == channelID && $0.deleted_at == nil }) }
    }

    func observeMessageFeed(channelID: String, request: MessageFeedRequest, receive: @MainActor (MessageFeedSnapshot) -> Void) async throws {
        guard ProcessInfo.processInfo.arguments.contains("--uitesting-paged-history") else {
            try await observeMessages(channelID: channelID) { receive(MessageFeedSnapshot(messages: $0)) }
            return
        }
        let demand = request.demand ?? MessageFeedDemand(request)
        // 取得済みの件数を超える窓の要求は、画面テストが解放するまで待たせる。
        var allowed = 50
        let gate = Task { @MainActor in
            for await _ in demand.subscribe() where demand.windows.values.contains(where: { $0.limit > 50 }) {
                await PreviewTestControl.waitForHistory()
                allowed = .max
                return
            }
        }
        defer { gate.cancel() }
        if demand.windows.values.contains(where: { $0.limit > 50 }) { await PreviewTestControl.waitForHistory(); allowed = .max }
        try await observeMessages(channelID: channelID) { rows in
            let rows = rows ?? []
            var selected = Set<String>()
            var windows: [String: MessageWindow] = [:]
            for window in demand.windows.values {
                let limit = min(window.limit, allowed)
                self.historyLimits[window.parentID ?? "root"] = limit
                let count = rows.filter { $0.parent_id == window.parentID }.count
                windows[window.parentID ?? "root"] = MessageWindow(parentID: window.parentID, limit: limit, hasMore: count > limit)
                selected.formUnion(rows.filter { $0.parent_id == window.parentID }.suffix(limit).map(\.id))
                if let parent = window.parentID { selected.insert(parent) }
            }
            let active = windows[demand.activeKey]
            receive(MessageFeedSnapshot(messages: rows.filter { selected.contains($0.id) },
                                        hasMore: active?.hasMore ?? false, loadedLimit: active?.limit ?? 0, windows: windows))
        }
    }

    func observeMessages(channelID: String, receive: @MainActor ([Message]?) -> Void) async throws {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-long-history") {
            try await Task.sleep(for: .milliseconds(300))
        }
        while !Task.isCancelled {
            let manualIncoming = ProcessInfo.processInfo.arguments.contains("--uitesting-long-history")
            var delivered = false
            if let incomingReply, incomingReply.channelID == channelID, manualIncoming ? PreviewTestControl.shared.incomingReleased : ContinuousClock.now >= incomingReply.at {
                self.incomingReply = nil
                delivered = true
                let replyContent = ProcessInfo.processInfo.arguments.contains("--uitesting-short-thread")
                    ? "別の端末からの返信\n追加の確認事項です。\n返信が増えても\n最新の内容を\n入力欄の上に\n表示します。" : "別の端末からの返信"
                allMessages.append(Message(id: UUID().uuidString.lowercased(), user_id: colleague.id, channel_id: incomingReply.channelID,
                                           content: "別の端末からの新着", created_at: Date().ISO8601Format(),
                                           display_data: MessageDisplayData(reactions: [])))
                allMessages.append(Message(id: UUID().uuidString.lowercased(), user_id: colleague.id, channel_id: incomingReply.channelID,
                                           content: replyContent, created_at: Date().ISO8601Format(), parent_id: incomingReply.parentID,
                                           display_data: MessageDisplayData(reactions: [])))
            }
            receive(allMessages.filter { $0.channel_id == channelID })
            if manualIncoming, delivered {
                PreviewTestControl.shared.incomingDelivered = true
            }
            try await Task.sleep(for: .milliseconds(200))
        }
    }
    private var uploadedAttachments: [String: MessageAttachment] = [:]
    private var encryptedUploads: [String: Data] = [:]

    func prepareAttachmentDraft(in workspace: WorkspaceStore) async {
        let readiness = Observations { workspace.hasLoaded || !workspace.active }
        for await ready in readiness where ready { break }
        guard workspace.active, !Task.isCancelled else { return }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let urls = ["添付確認.txt", "削除確認.txt"].map { directory.appendingPathComponent($0) }
            for url in urls { try Data("画面テスト用の添付です。".utf8).write(to: url) }
            await workspace.conversation(for: allChannels[0]).importFiles(urls, parentID: nil)
        } catch { workspace.error = "テスト用の添付を用意できませんでした。" }
    }

    func upload(_ attachment: DraftAttachment, channelID: String) async throws -> String {
        let id = UUID().uuidString.lowercased()
        uploadedAttachments[id] = MessageAttachment(id: id, file_name: attachment.fileName, content_type: attachment.contentType)
        return id
    }

    func uploadEncrypted(_ ciphertext: Data, channelID: String) async throws -> String {
        let id = UUID().uuidString.lowercased()
        encryptedUploads[id] = ciphertext
        return id
    }

    func send(id: String, channelID: String, content: String, parentID: String?, attachmentIDs: [String] = [], sensitiveAttachmentIDs: [String] = []) async throws -> Message {
        if failNextSend { failNextSend = false; throw URLError(.notConnectedToInternet) }
        if let existing = allMessages.first(where: { $0.id == id }) { return existing }
        let attachments = attachmentIDs.compactMap { id -> MessageAttachment? in
            guard var attachment = uploadedAttachments[id] else { return nil }
            attachment.is_sensitive = sensitiveAttachmentIDs.contains(id)
            return attachment
        }
        let message = Message(id: id, user_id: currentUser.id, channel_id: channelID, content: content,
                              created_at: Date().ISO8601Format(), parent_id: parentID,
                              display_data: MessageDisplayData(reactions: [], attachments: attachments))
        allMessages.append(message)
        if let parentID, ProcessInfo.processInfo.arguments.contains("--uitesting-live-message") {
            let arguments = ProcessInfo.processInfo.arguments
            let delay: Double = arguments.contains("--uitesting-short-thread") ? 10 : 5
            incomingReply = (.now.advanced(by: .seconds(delay)), channelID, parentID)
        }
        return message
    }
    func edit(id: String, content: String) async throws -> Message {
        guard let index = allMessages.firstIndex(where: { $0.id == id }) else { throw ZooError.invalidResponse }
        allMessages[index].content = content
        allMessages[index].updated_at = Date().ISO8601Format()
        return allMessages[index]
    }
    func delete(id: String) async throws { allMessages.removeAll { $0.id == id } }
    func markRead(channelID: String, messageID: String) async throws {
        if ProcessInfo.processInfo.arguments.contains("--uitesting-read-save-retry"), !failedReadSaveOnce {
            failedReadSaveOnce = true
            throw URLError(.notConnectedToInternet)
        }
        readPositions[channelID] = allMessages.first { $0.id == messageID }?.created_at
    }
    func createChannel(id: String, name: String, description: String, isPrivate: Bool, encrypted: Bool) async throws -> Channel {
        let channel = Channel(id: id, channel_name: name, description: description, is_private: isPrivate, is_dm: false,
                              encrypted: encrypted ? true : nil, created_user_id: currentUser.id)
        allChannels.append(channel)
        return channel
    }

    func markChannelRead(channelID: String) async throws -> ChannelReadState {
        if let latest = allMessages.filter({ $0.channel_id == channelID && $0.parent_id == nil && $0.deleted_at == nil })
            .max(by: { $0.created_at < $1.created_at }) {
            try await markRead(channelID: channelID, messageID: latest.id)
        }
        return try await readStates().first { $0.channel_id == channelID }
            ?? ChannelReadState(channel_id: channelID, has_unread: false, last_read_at: nil)
    }
    func updateChannel(id: String, name: String?, description: String) async throws -> Channel {
        guard let index = allChannels.firstIndex(where: { $0.id == id }), allChannels[index].canManage(by: currentUser) else {
            throw ZooError.rejected(403, "チャンネルを変更できません。")
        }
        if let name { allChannels[index].channel_name = name }
        allChannels[index].description = description
        allChannels[index].updated_at = Date().ISO8601Format()
        return allChannels[index]
    }
    func archiveChannel(id: String) async throws -> Channel {
        guard let index = allChannels.firstIndex(where: { $0.id == id }), allChannels[index].canManage(by: currentUser) else {
            throw ZooError.rejected(403, "チャンネルを変更できません。")
        }
        allChannels[index].archive_at = Date().ISO8601Format()
        allChannels[index].updated_at = allChannels[index].archive_at
        return allChannels[index]
    }
    func dmMemberships() async throws -> [ChannelMembership] { await respond("dmMemberships", memberships) }

    func unarchiveChannel(id: String) async throws -> Channel {
        guard let index = allChannels.firstIndex(where: { $0.id == id }), allChannels[index].canAdminister(by: currentUser) else {
            throw ZooError.rejected(403, "チャンネルを変更できません。")
        }
        allChannels[index].archive_at = nil
        allChannels[index].updated_at = Date().ISO8601Format()
        return allChannels[index]
    }

    func leaveChannel(id: String) async throws {
        if let channel = allChannels.first(where: { $0.id == id }), !channel.is_private && !channel.is_dm {
            unjoinedPublicIDs.insert(id)
        } else {
            if let dm = allChannels.first(where: { $0.id == id && $0.is_dm && !$0.isGroupDM }) {
                leftOneToOneDMs.removeAll { $0.id == dm.id }
                leftOneToOneDMs.append(dm)
            }
            allChannels.removeAll { $0.id == id }
        }
        memberOverrides[id]?.removeAll { $0.user_id == currentUser.id }
        memberships.removeAll { $0.channel_id == id && $0.user_id == currentUser.id }
    }

    func addChannelMember(id: String, userID: String) async throws {
        var values = try await members(channelID: id)
        if !values.contains(where: { $0.user_id == userID }) { values.append(ChannelMembership(channel_id: id, user_id: userID)) }
        memberOverrides[id] = values
    }

    func removeChannelMember(id: String, userID: String) async throws {
        memberOverrides[id] = try await members(channelID: id).filter { $0.user_id != userID }
    }

    func threadDetails(id: String, participants: Bool) async throws -> ThreadDetails {
        guard let root = allMessages.first(where: { $0.id == id }),
              let channel = allChannels.first(where: { $0.id == root.channel_id }) else { throw ZooError.rejected(404, "スレッドがありません。") }
        let membership = threadMemberships[id] ?? (ProcessInfo.processInfo.arguments.contains("--uitesting-thread-management") ? "none" : "joined")
        let participants = membership == "joined" ? [colleague, currentUser] : [colleague]
        return ThreadDetails(id: id, channel_id: root.channel_id, membership: membership, can_participate: channel.canCall,
            thread_archive_at: ProcessInfo.processInfo.arguments.contains("--uitesting-archived-thread") && !reopenedThreads.contains(id) ? "2026-11-20T00:00:00Z" : nil,
            root_deleted: root.deleted_at != nil, participant_count: participants.count,
            participants: participants.map { ThreadParticipant(id: $0.id, user_name: $0.user_name, display_name: $0.display_name, avatar_url: $0.avatar_url) })
    }

    func changeThread(id: String, action: ThreadAction) async throws -> ThreadDetails {
        switch action {
        case .join: threadMemberships[id] = "joined"
        case .leave: threadMemberships[id] = "left"
        case .unarchive: reopenedThreads.insert(id)
        }
        return try await threadDetails(id: id, participants: true)
    }

    func joinChannel(id: String) async throws {
        unjoinedPublicIDs.remove(id)
        if var members = memberOverrides[id], !members.contains(where: { $0.user_id == currentUser.id }) {
            members.append(ChannelMembership(channel_id: id, user_id: currentUser.id))
            memberOverrides[id] = members
        }
    }

    private func ensureMemberships(for channelID: String, participants: [String]) {
        for uid in participants where !memberships.contains(where: { $0.channel_id == channelID && $0.user_id == uid }) {
            memberships.append(ChannelMembership(channel_id: channelID, user_id: uid))
        }
    }

    func directMessage(userIDs: [String], encrypted: Bool) async throws -> Channel {
        let id = UUID().uuidString.lowercased()
        if userIDs.count == 1 {
            let pair = [currentUser.id, userIDs[0]].sorted()
            let plainName = "dm:\(pair[0]):\(pair[1])"
            let encryptedName = "edm:\(pair[0]):\(pair[1])"
            let participants = Array(Set([currentUser.id, userIDs[0]])).sorted()
            if let channel = allChannels.first(where: { $0.channel_name == encryptedName }) {
                if channel.encrypted != true { throw MessageEncryptionError.downgraded }
                ensureMemberships(for: channel.id, participants: participants)
                return channel
            }
            if let leftIndex = leftOneToOneDMs.firstIndex(where: { $0.channel_name == encryptedName }) {
                let restored = leftOneToOneDMs.remove(at: leftIndex)
                if restored.encrypted != true { throw MessageEncryptionError.downgraded }
                allChannels.append(restored)
                ensureMemberships(for: restored.id, participants: participants)
                return restored
            }
            if let index = allChannels.firstIndex(where: { $0.channel_name == plainName }) {
                if encrypted {
                    var converted = allChannels[index]
                    converted.channel_name = encryptedName
                    converted.encrypted = true
                    allChannels[index] = converted
                    ensureMemberships(for: converted.id, participants: participants)
                    return converted
                }
                ensureMemberships(for: allChannels[index].id, participants: participants)
                return allChannels[index]
            }
            if let leftIndex = leftOneToOneDMs.firstIndex(where: { $0.channel_name == plainName }) {
                var restored = leftOneToOneDMs.remove(at: leftIndex)
                if encrypted {
                    restored.channel_name = encryptedName
                    restored.encrypted = true
                }
                allChannels.append(restored)
                ensureMemberships(for: restored.id, participants: participants)
                return restored
            }
            let name = encrypted ? encryptedName : plainName
            let channel = Channel(id: id, channel_name: name, is_private: true, is_dm: true, encrypted: encrypted ? true : nil)
            ensureMemberships(for: id, participants: participants)
            allChannels.append(channel)
            return channel
        }
        let name = "dm:group:\(id)"
        let channel = Channel(id: id, channel_name: name, is_private: true, is_dm: true, encrypted: encrypted ? true : nil)
        memberships += Array(Set([currentUser.id] + userIDs)).sorted().map { ChannelMembership(channel_id: id, user_id: $0) }
        allChannels.append(channel)
        return channel
    }
    private static let channelNoticeID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
    private static let followNoticeID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"

    func channelNoticeSnapshot() async throws -> [ChannelNotice] {
        let kind = ProcessInfo.processInfo.arguments.contains("--uitesting-keyword-notice") ? "keyword" :
            ProcessInfo.processInfo.arguments.contains("--uitesting-channel-message-notice") ? "channel_message" :
            ProcessInfo.processInfo.arguments.contains("--uitesting-reply-notice") ? "reply" : "mention"
        let message = (kind == "reply" ? allMessages.last { $0.parent_id == Self.messageID } : nil)
            ?? allMessages.first { $0.id == Self.messageID }
        let display = ChannelNotice.Display(channel: .init(channel_name: "一般"),
                                            actor: .init(display_name: colleague.name, user_name: colleague.user_name, avatar_url: nil),
                                            message: message.map { .init(content: $0.content) },
                                            reactions: [])
        return [ChannelNotice(id: Self.channelNoticeID, user_id: currentUser.id, actor_id: colleague.id,
                              channel_id: Self.channelID, message_id: message?.id ?? Self.messageID, notification_type: kind,
                              created_at: Date(timeIntervalSinceNow: -86_400).ISO8601Format(), is_read: readNotices.contains(Self.channelNoticeID), display: display)]
    }

    // 通知の時刻は「1日前」「2日前」と相対表示されるので、撮影日が変わっても同じ表示になるよう、今を基準にする。
    func observeInbox(receive: @MainActor ([ChannelNotice]?) -> Void) async throws {
        while !Task.isCancelled {
            receive(try await channelNoticeSnapshot())
            try await Task.sleep(for: .milliseconds(200))
        }
    }

    func federatedNotices(before: String?) async throws -> FederatedNoticePage {
        let testsRefresh = ProcessInfo.processInfo.arguments.contains("--uitesting-inbox-refresh")
        if testsRefresh, before == nil {
            try await Task.sleep(for: .seconds(1))
            inboxRefreshCount += 1
        }
        let read = readNotices.contains(Self.followNoticeID)
        let follow = FederatedNotice(id: Self.followNoticeID, actor_id: "https://example.invalid/users/hana",
                                     display_name: "はな", avatar: nil, kind: "follow_request", activity_id: "follow-1",
                                     post_id: nil, content: testsRefresh ? "通知の取得：\(inboxRefreshCount)回目" : nil,
                                     created_at: Date(timeIntervalSinceNow: -172_800).ISO8601Format(),
                                     is_read: read, pending: followPending, reaction: nil)
        let older: [FederatedNotice] = testsRefresh && ProcessInfo.processInfo.arguments.contains("--uitesting-long-inbox") ? (1...30).map { index in
            FederatedNotice(id: "older-\(index)", actor_id: "https://example.invalid/users/hana",
                            display_name: "はな", avatar: nil, kind: "reply", activity_id: "reply-\(index)",
                            post_id: nil, content: String(repeating: "以前の通知です。", count: index % 5 + 1),
                            created_at: "2026-11-16T09:00:\(String(format: "%02d", 30 - index))Z",
                            is_read: true, pending: false, reaction: nil)
        } : []
        return .init(items: before == nil ? [follow] + older : [], unread_count: read ? 0 : 1, next_cursor: nil)
    }

    func federatedNotices(ids: [String]) async throws -> [FederatedNotice] {
        try await federatedNotices(before: nil).items.filter { ids.contains($0.id) }
    }

    func observeHomeUpdates(refresh: @MainActor () async -> Void) async throws {
        while !Task.isCancelled { try await Task.sleep(for: .seconds(60)) }
    }

    func acknowledgeNotices(ids: [String]?) async throws {
        readNotices.formUnion(ids ?? [Self.channelNoticeID, Self.followNoticeID])
    }

    func noticeContext(id: String) async throws -> InboxContext {
        InboxContext(message: allMessages.first(where: { $0.id == Self.messageID }).map { .init(content: $0.content) }, reactions: [])
    }

    func respondToFollow(actor: String, activity: String, accept: Bool) async throws { followPending = false }
}
#endif
