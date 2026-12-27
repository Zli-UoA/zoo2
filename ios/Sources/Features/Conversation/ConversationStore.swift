import Foundation
import ImageIO
import ZooCrypto
import Observation
import PhotosUI
import SwiftUI
import ZooCore

extension DraftAttachment: ChatFile {}

extension Message: ChatRow {
    var updatedDate: Date? { ZooDate.parse(updated_at ?? created_at) }

    func retainingDisplay(from remote: Message?) -> Message {
        var message = self
        if message.display_data == nil { message.display_data = remote?.display_data }
        return message
    }
}

@Observable @MainActor
final class ConversationStore {
    private(set) var channel: Channel
    let userID: String
    let typing: TypingStore
    private let client: any ChatClient
    private let isJoined: () -> Bool
    private let timeline: ChatTimeline<Message>
    var messages: [Message] { timeline.messages }
    private var messagesByID: [String: Message] { timeline.byID }
    var roots: [Message] { timeline.roots }
    private(set) var loading = true
    private(set) var syncError: String?
    private(set) var blocked = false
    private(set) var syncRequest = UUID()
    private(set) var showingCachedMessages = false
    /// 最初の窓だけを表示している間は false。live に追いつくまで既読化しない。
    private(set) var feedSettled = true
    private let history = ChatHistory()
    private var feedDemand: MessageFeedDemand { history.feedDemand }
    @ObservationIgnored private let feedMemory = MessageFeedMemory()
    var loadingOlder: Bool { history.loadingOlder }
    var historyRevision: Int { history.historyRevision }
    var viewingHistory: Bool { history.viewingHistory }
    var historyHasNewer: Bool { history.historyHasNewer }
    var loadingNewer: Bool { history.loadingNewer }
    var historyOpenEpoch: Int { history.historyOpenEpoch }
    var historyCloseEpoch: Int { history.historyCloseEpoch }
    var openingHistory: Bool { history.openingHistory }
    let composer = ChatComposer<DraftAttachment>(limit: DraftAttachment.maximumCount)
    var sending: Set<String> { composer.sending }
    var mutationInProgress: Bool { timeline.mutationInProgress }
    var drafts: [String: String] {
        get { composer.drafts }
        set { composer.send(action: .replaceDrafts(newValue)) }
    }
    var draftAttachments: [String: [DraftAttachment]] { composer.files }
    var importingAttachments: Set<String> { composer.importing }
    private var attachmentImportTasks: [String: Task<Void, Never>] = [:]
    private(set) var uploadStatus: [String: String] = [:]
    private var uploadedAttachmentIDs: [UUID: String] = [:]
    /// 暗号化して上げた添付（再送で作り直さない）。鍵を含むので、メモリーだけに置く。
    private var encryptedUploads: [UUID: AttachmentInfo] = [:]
    var sendErrors: [String: String] {
        get { composer.errors }
        set { composer.send(action: .replaceErrors(newValue)) }
    }
    var actionError: String? { timeline.actionError }
    var focusedMessageID: String? {
        didSet {
            followsFocusedMessageToLatest = false
            history.selectFeed(parentID: feedDemand.activeParentID, focusedMessageID: focusedMessageID)
        }
    }
    private(set) var followsFocusedMessageToLatest = false
    /// 暗号化チャンネルの復号と送信（#685）。ないとき（プレビューなど）は、暗号化チャンネルを開けない。
    @ObservationIgnored var e2ee: (any ConversationEncryption)?
    /// ユーザー名からユーザー ID を引く（暗号化チャンネルの送信に付ける `mentions` を作る）。
    /// 暗号化チャンネルだったはずなのに、サーバーが平文だと返している（格下げ）。送信を止める。
    @ObservationIgnored var isDowngraded: () -> Bool = { false }
    /// ユーザー ID から表示名を引く（鍵を配れない相手の表示に使う）。
    @ObservationIgnored var displayName: (String) -> String = { $0 }
    /// 送信欄の上に出す、配布先の要約（暗号化チャンネルで、気付いてほしいことがあるときだけ）。
    private(set) var recipientSummary: MessageEncryption.RecipientSummary?
    @ObservationIgnored private var recipientSummaryGeneration = 0

    var recipientWarning: String {
        recipientSummary?.undeliverable.contains { $0.userID == userID } == true
            ? "自分の鍵を確認できないため、送信できません"
            : "次の相手には届きません。ほかの配布先には送信されます"
    }

    /// 配布先の要約を読み直す（会話を開いたとき、鍵が届いたとき）。
    func refreshRecipientSummary() async {
        guard sending.isEmpty, !Task.isCancelled else { return }
        recipientSummaryGeneration += 1
        let generation = recipientSummaryGeneration, epoch = accessGeneration
        guard active, !blocked, channel.encrypted == true, let e2ee, e2ee.isReady else { recipientSummary = nil; return }
        guard let summary = await e2ee.recipientSummary(channelID: channel.id) else { return }
        guard active, !blocked, sending.isEmpty, !Task.isCancelled,
              epoch == accessGeneration, generation == recipientSummaryGeneration else { return }
        recipientSummary = summary.isEmpty ? nil : summary
    }

    /// 鍵を配れない相手を、名前と理由で説明する。
    func describe(_ error: any Error) -> String {
        guard case MessageEncryptionError.undeliverableUsers(let users) = error else { return error.localizedDescription }
        let lines = users.map { "・\(displayName($0.userID))：\(Self.reasonText($0.reason))" }
        return "鍵を配れない参加者がいるため、送りませんでした。\n" + lines.joined(separator: "\n")
    }

    static func reasonText(_ reason: MessageEncryption.Undeliverable.Reason) -> String {
        switch reason {
        case .notSetUp: "暗号化を設定していません"
        case .invalidKeys: "鍵が正しくありません"
        case .needsReverification: "鍵が変わりました。再検証が必要です"
        case .needsUnlock: "この端末が解錠されていません"
        case .pinPending: "鍵の確認を保存できていません"
        case .blocked: "鍵を配れません"
        case .warning: "鍵の警告があります"
        case .deliveryFailed: "鍵を届けられませんでした"
        }
    }

    @ObservationIgnored var userIDForName: (String) -> String? = { _ in nil }

    private func encryptedMentions(_ content: String) -> EncryptedMentions {
        EncryptedMentions.extract(from: content, userIDForName: userIDForName)
    }
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    @ObservationIgnored weak var forwardedMessages: ForwardedMessages?
    @ObservationIgnored var onAccessRevoked: (() -> Void)?
    @ObservationIgnored var onRead: (() -> Void)?
    @ObservationIgnored var onReactionAdded: ((String) -> Void)?
    private let reactionStore: ChatReactions<MessageReaction>
    var canonicalEmoji: (String) -> String {
        get { reactionStore.canonicalEmoji }
        set { reactionStore.canonicalEmoji = newValue }
    }
    private var fallbackAttachments: [String: [MessageAttachment]] = [:]
    private(set) var attachmentSyncError: String?
    private var attachmentGeneration = UUID()
    private(set) var reactionSyncError: String?
    private var reactionStreamGeneration = UUID()
    private(set) var active = true
    private var streamGeneration = UUID()
    private(set) var accessGeneration = UUID()
    var readError: String? { timeline.readError }

    init(channel: Channel, client: any ChatClient, userID: String, isJoined: @escaping () -> Bool = { true }) {
        self.channel = channel
        self.client = client
        self.userID = userID
        self.isJoined = isJoined
        let timeline = ChatTimeline<Message>(channelID: channel.id, userID: userID)
        self.timeline = timeline
        reactionStore = ChatReactions(userID: userID, contains: { timeline.byID[$0] != nil },
                                      embedded: { timeline.byID[$0]?.display_data?.reactions },
                                      canonical: ReactionEmoji.key)
        typing = TypingStore(client: client, channelID: channel.id, userID: userID)
        typing.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
    }

    /// 暗号化チャンネルを、この端末で読み書きできる（復号の仕組みがある）。
    var supportsEncryption: Bool { e2ee != nil }
    /// 復号の結果が変わりうるたびに増える（鍵が届いた、解錠した）。
    var decryptionRevision: Int { e2ee?.revision ?? 0 }
    var isPublicPreview: Bool { !channel.is_dm && !channel.is_private && channel.archive_at == nil && !isJoined() }
    var canPost: Bool {
        active && !blocked && !isPublicPreview && !showingCachedMessages &&
        channel.allowsPosting(encryptionReady: e2ee?.isReady == true)
    }
    var postingRestrictionMessage: String? {
        if channel.encrypted == true {
            guard e2ee != nil else { return "暗号化された会話には送信できません" }
            if e2ee?.isReady != true { return E2eeText.sendNeedsUnlock }
        }
        if !active || blocked || channel.deleted_at != nil { return "このチャンネルには送信できません" }
        if channel.archive_at != nil { return "アーカイブ済みのチャンネルです" }
        return nil
    }
    var canCall: Bool { active && !blocked && !isPublicPreview && channel.canCall }
    func message(id: String) -> Message? { messagesByID[id] }
    var focusedThreadID: String? {
        guard let focusedMessageID, let parent = messagesByID[focusedMessageID]?.parent_id,
              messagesByID[parent] != nil else { return nil }
        return parent
    }
    func replies(to id: String) -> [Message] { timeline.replies[id] ?? [] }
    func replyCount(to id: String) -> Int { max(messagesByID[id]?.display_data?.reply_count ?? 0, replies(to: id).count) }

    func prepareForThread(_ id: String) {
        focusedMessageID = nil
        if messagesByID[id] == nil { loading = true }
    }
    func draftKey(_ parentID: String?) -> String { ChatComposer<DraftAttachment>.key(parentID) }
    func validContent(_ text: String) -> Bool { ChatTimeline<Message>.validContent(text) }

    func canSend(parentID: String?) -> Bool {
        attachmentImportTasks[draftKey(parentID)] == nil && composer.canSend(parentID: parentID, canPost: canPost)
    }

    func importFiles(_ urls: [URL], parentID: String?) async {
        await importAttachments(count: urls.count, parentID: parentID) {
            try await DraftAttachment.importing(urls)
        }
    }

    func importPhotos(_ items: [PhotosPickerItem], parentID: String?) {
        startAttachmentImport(count: items.count, parentID: parentID) {
            var files: [DraftAttachment] = []
            for item in items {
                try Task.checkCancellation()
                guard let file = try await item.loadTransferable(type: DraftAttachment.self) else {
                    throw AttachmentImportError.photoUnavailable
                }
                files.append(file)
            }
            return files
        }
    }

    @discardableResult
    func startAttachmentImport(count: Int, parentID: String?,
                               load: @escaping @MainActor () async throws -> [DraftAttachment]) -> Task<Void, Never>? {
        let key = draftKey(parentID)
        guard canPost, !sending.contains(key), !importingAttachments.contains(key),
              attachmentImportTasks[key] == nil, count > 0 else { return nil }
        let epoch = accessGeneration
        // 開閉で入力欄が再作成されても取り込みを継続し、ログアウトや権限喪失時だけ破棄する。
        let task = Task {
            defer { if epoch == accessGeneration { attachmentImportTasks[key] = nil } }
            guard epoch == accessGeneration, !Task.isCancelled else { return }
            await importAttachments(count: count, parentID: parentID, load: load)
        }
        attachmentImportTasks[key] = task
        return task
    }

    func importAttachments(count: Int, parentID: String?, load: @MainActor () async throws -> [DraftAttachment]) async {
        await composer.addFiles(count: count, parentID: parentID, canPost: canPost, load: load)
    }

    func removeAttachment(_ id: UUID, parentID: String?) {
        guard composer.send(action: .remove(id, parentID: parentID)) else { return }
        uploadedAttachmentIDs[id] = nil
        encryptedUploads[id] = nil
    }

    func setAttachmentSensitive(_ id: UUID, sensitive: Bool, parentID: String?) {
        if canPost { composer.send(action: .sensitive(id, sensitive, parentID: parentID)) }
    }

    private func clearDraftAttachments() {
        attachmentImportTasks.values.forEach { $0.cancel() }
        attachmentImportTasks = [:]
        composer.send(action: .reset(keepText: active))
        timeline.invalidate()
        uploadedAttachmentIDs = [:]
        encryptedUploads = [:]
        uploadStatus = [:]
    }

    func update(_ channel: Channel) {
        let previouslyEncrypted = self.channel.encrypted
        if channel.encrypted != self.channel.encrypted {
            streamGeneration = UUID()
            accessGeneration = UUID()
            clearReactions()
            clearAttachments()
            clearDraftAttachments()
        }
        self.channel = channel
        if !canPost { typing.stop() }
        // 暗号化への切り替えのときだけ、平文の履歴と閲覧の権限を捨てる（すでに暗号化なら、通常の更新で履歴を消さない）。
        if channel.encrypted == true, previouslyEncrypted != true {
            onAccessRevoked?()
            timeline.send(action: .clear(keepingWrites: false))
        }
        // 暗号化に変わったら、暗号化チャンネルとして読み直す（平文の行は消した）。
        if channel.encrypted != previouslyEncrypted {
            feedMemory.reset()
            if supportsEncryption { syncRequest = UUID() }
        }
    }

    /// 今の購読の要求（`run` が `encrypted` を足して渡すので、同じ条件で比べる）。
    private var currentFeedRequest: MessageFeedRequest {
        var request = MessageFeedRequest()
        request.encrypted = channel.encrypted == true
        request.memory = feedMemory
        request.demand = feedDemand
        return request
    }

    func run() async {
        guard !Task.isCancelled else { return }
        guard active, channel.encrypted != true || supportsEncryption else { loading = false; return }
        let epoch = UUID()
        streamGeneration = epoch
        blocked = false
        loading = loading || messages.isEmpty
        var delay = 2
        while active, !Task.isCancelled, epoch == streamGeneration {
            do {
                var writesAtStart = reactionStore.reactionWrites
                let request = currentFeedRequest
                try await client.observeMessageFeed(channelID: channel.id, request: request) { update in
                    guard self.active, !Task.isCancelled, self.streamGeneration == epoch else { return }
                    self.showingCachedMessages = update.fromCache
                    self.feedSettled = update.settled
                    self.history.receive(windows: update.windows, fromCache: update.fromCache,
                                         hasMessages: update.messages != nil, info: update.history,
                                         generation: update.historyGeneration)
                    if let snapshot = update.messages {
                        self.apply(snapshot)
                        if !update.fromCache { self.reactionStore.acceptFreshSnapshot(&writesAtStart, isFallback: false) }
                        self.loading = false
                        self.syncError = nil
                        delay = 2
                    } else {
                        self.timeline.send(action: .clear(keepingWrites: true))
                        self.loading = true
                    }
                }
                try Task.checkCancellation()
                throw ZooError.invalidResponse
            } catch {
                guard active, !Task.isCancelled, !(error is CancellationError), epoch == streamGeneration else { return }
                loading = false
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                if case ZooError.rejected(let status, _) = error, status == 403 || status == 404 {
                    revokeAccess()
                    return
                }
                syncError = "更新を取得できません。接続を確認して再試行しています。"
                history.interrupted()
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    func selectFeed(parentID: String?) { history.selectFeed(parentID: parentID, focusedMessageID: focusedMessageID) }
    func hasOlder(parentID: String?) -> Bool { history.hasOlder(parentID: parentID) }

    func openHistory(around messageID: String, createdAt: String) {
        history.openHistory(around: messageID, createdAt: createdAt,
                            allowed: active && !blocked && !loading && !showingCachedMessages)
    }

    func cancelHistoryOpening() { history.cancelHistoryOpening() }
    func closeHistory() { history.closeHistory() }
    func loadNewer() { history.loadNewer(allowed: active && !blocked && !loading) }

    func loadOlder(parentID: String?) {
        history.loadOlder(parentID: parentID,
                          allowed: active && !blocked && !loading && !showingCachedMessages && syncError == nil)
    }

    func retryAccess() {
        guard active else { return }
        blocked = false
        syncRequest = UUID()
    }

    private func revokeAccess() {
        feedMemory.reset()
        typing.stop()
        onAccessRevoked?()
        accessGeneration = UUID()
        clearAttachments()
        clearDraftAttachments()
        streamGeneration = UUID()
        blocked = true
        loading = false
        timeline.send(action: .clear(keepingWrites: false))
        focusedMessageID = nil
        clearReactions()
        syncError = "このチャンネルを閲覧できません。一覧を更新してください。"
    }

    func apply(_ snapshot: [Message]) {
        timeline.send(action: .snapshot(snapshot), prepare: prepareDisplay)
        reactionStore.reconcileReactionWrites()
    }

    /// 復号の結果が変わりうるとき（鍵が届いた、解錠した）に、表示を作り直す。
    func redecrypt() {
        guard channel.encrypted == true, e2ee != nil else { return }
        timeline.send(action: .render, prepare: prepareDisplay)
        reactionStore.reconcileReactionWrites()
    }

    private func prepareDisplay(_ rows: inout [String: Message]) {
        if channel.encrypted == true, let e2ee {
            // 最初の暗号化したメッセージ（暗号文か `epoch` のある行）の作成日時。これより後ろの平文の行だけに警告を付ける。
            let firstEncrypted = rows.values.filter { $0.ciphertext != nil || $0.epoch != nil }
                .compactMap { $0.date }.min()
            // 復号した本文は、この表示のためだけにメモリーに置く（保存しない）。
            for (id, message) in rows {
                var shown = message
                guard message.ciphertext != nil else {
                    if message.epoch == nil {
                        // 暗号化に切り替える前の平文のメッセージ（#367）。本文はそのまま出し、編集させない。区切りより上の行には
                        // 印を付けず、暗号化したメッセージより後ろの行だけに警告を出す（#564）。
                        shown.e2eeLegacy = true
                        if let first = firstEncrypted, let created = message.date, created > first {
                            shown.e2eeNotice = E2eeText.unencryptedBadge
                            shown.e2eeNoticeDetail = E2eeText.unencryptedBadgeHelp
                        }
                    } else {
                        // 暗号化チャンネルとして送った行（`epoch` がある）なのに暗号文がない。正しいサーバーは作れないので、
                        // サーバーが `content` を返していても表示しない。
                        shown.content = ""
                        shown.display_data?.attachments = []
                        shown.e2eeNotice = E2eeText.unencrypted
                    }
                    rows[id] = shown
                    continue
                }
                let result = e2ee.decrypt(message)
                shown.content = result.body ?? ""
                if let mentions = result.payload?.mentions {
                    shown.e2eeMentions = DecryptedMentions(userIDs: Set(mentions.userIds), channel: mentions.channel, here: mentions.here)
                }
                // 暗号化メッセージの添付は、復号した本文の `attachments` だけを根拠にする（サーバーの添付の行は、`encrypted.bin` で、
                // 中身も大きさも信用できない）。空でも、サーバー由来の添付を残さない。
                var display = shown.display_data ?? MessageDisplayData()
                // サーバーの行の `is_sensitive` だけは読む（NSFW のチャンネルでは、本文の `sensitive` がなくてもぼかす）。
                let serverSensitive = Set((shown.display_data?.attachments ?? []).filter { $0.is_sensitive == true }.map { $0.id.lowercased() })
                display.attachments = (result.payload?.attachments ?? []).map {
                    MessageAttachment(decrypted: $0, serverSensitive: serverSensitive.contains($0.attachmentId.lowercased()))
                }
                shown.display_data = display
                shown.e2eeNotice = result.notice ?? (result.revision == .stale ? E2eeText.revisionStale
                    : result.revision == .conflict ? E2eeText.revisionConflict : nil)
                rows[id] = shown
            }
        }
    }

    /// 画像の大きさ（暗号化した添付の `width`、`height`）。読めなければ `nil`。
    private static func imageSize(_ data: Data, contentType: String) -> (width: UInt32, height: UInt32)? {
        guard contentType.lowercased().hasPrefix("image/"),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, let w = UInt32(exactly: width), let h = UInt32(exactly: height) else { return nil }
        return (w, h)
    }

    func send(parentID: String? = nil) async {
        let key = draftKey(parentID)
        guard attachmentImportTasks[key] == nil else { return }
        let epoch = accessGeneration
        if sending.contains(key) { return }
        var recipientsResolved = false
        defer { if epoch == accessGeneration { uploadStatus[key] = nil } }
        let id = await composer.submit(parentID: parentID, canPost: canPost, describe: { error in
            if channel.encrypted == true, !recipientsResolved {
                recipientSummaryGeneration += 1
                recipientSummary = nil
            }
            return describe(error)
        }, expired: { onExpiredSession?() }) { pending in
            typing.activity(false, parentID: parentID)
            for id in pending.invalidated { uploadedAttachmentIDs[id] = nil; encryptedUploads[id] = nil }
            let content = pending.content
            let attachments = pending.files
            if channel.encrypted == true {
                // 暗号化チャンネルでは本文も添付も暗号化してから送る。
                guard !isDowngraded() else { throw MessageEncryptionError.downgraded }
                guard let e2ee else { throw ZooError.rejected(403, "この会話には投稿できません。") }
                var infos: [AttachmentInfo] = []
                for (index, attachment) in attachments.enumerated() {
                    try Task.checkCancellation()
                    guard epoch == accessGeneration else { return nil }
                    uploadStatus[key] = "ファイルを送信中（\(index + 1)/\(attachments.count)）"
                    if var known = encryptedUploads[attachment.id] {
                        known.sensitive = attachment.isSensitive
                        infos.append(known)
                        continue
                    }
                    // 暗号化してから上げる。ファイル名・MIME・大きさは、本文と同じ暗号文の中にだけ入れる。
                    let plaintext = try Data(contentsOf: attachment.file.url)
                    let encrypted = encryptAttachment(plaintext: plaintext)
                    let id = try await client.uploadEncrypted(encrypted.ciphertext, channelID: channel.id)
                    try Task.checkCancellation()
                    guard epoch == accessGeneration else { return nil }
                    let size = Self.imageSize(plaintext, contentType: attachment.contentType)
                    let info = AttachmentInfo(attachmentId: id, name: attachment.fileName, mimetype: attachment.contentType,
                                              size: UInt64(plaintext.count), width: size?.width, height: size?.height,
                                              sensitive: attachment.isSensitive, file: encrypted.file)
                    encryptedUploads[attachment.id] = info
                    infos.append(info)
                }
                uploadStatus[key] = attachments.isEmpty ? nil : "メッセージを送信中…"
                composer.attempted(pending)
                try await e2ee.send(channelID: channel.id, id: pending.id, parentID: parentID, body: content, attachments: infos,
                                    mentions: encryptedMentions(content)) { [weak self] summary in
                    guard let self, active, !blocked, epoch == accessGeneration else { return }
                    recipientsResolved = true
                    recipientSummaryGeneration += 1
                    recipientSummary = summary.isEmpty ? nil : summary
                }
                try Task.checkCancellation()
                guard active, !blocked, epoch == accessGeneration else { return nil }
                for file in attachments { encryptedUploads[file.id] = nil }
                return pending.id
            }
            var uploaded: [MessageAttachment] = []
            for (index, attachment) in attachments.enumerated() {
                try Task.checkCancellation()
                guard epoch == accessGeneration else { return nil }
                guard canPost else { throw ZooError.rejected(403, "この会話には投稿できません。") }
                uploadStatus[key] = "ファイルを送信中（\(index + 1)/\(attachments.count)）"
                let id: String
                if let existing = uploadedAttachmentIDs[attachment.id] { id = existing }
                else {
                    id = try await client.upload(attachment, channelID: channel.id)
                    try Task.checkCancellation()
                    guard epoch == accessGeneration else { return nil }
                    uploadedAttachmentIDs[attachment.id] = id
                    guard canPost else { throw ZooError.rejected(403, "この会話には投稿できません。") }
                }
                uploaded.append(MessageAttachment(id: id, file_name: attachment.fileName,
                                                  content_type: attachment.contentType, is_sensitive: true))
            }
            uploadStatus[key] = attachments.isEmpty ? nil : "メッセージを送信中…"
            composer.attempted(pending)
            var message = try await client.send(id: pending.id, channelID: channel.id, content: content,
                                                parentID: parentID, attachmentIDs: uploaded.map(\.id),
                                                sensitiveAttachmentIDs: zip(attachments, uploaded).compactMap { draft, uploaded in
                                                    draft.isSensitive ? uploaded.id : nil
                                                })
            try Task.checkCancellation()
            guard active, !blocked, epoch == accessGeneration, channel.encrypted != true else { return nil }
            if !uploaded.isEmpty, message.display_data?.attachments.isEmpty != false {
                // センシティブ属性が同期されるまでは、添付を自動で表示しない。
                if message.display_data == nil { message.display_data = MessageDisplayData() }
                message.display_data?.attachments = uploaded
            }
            timeline.send(action: .posted(message), prepare: prepareDisplay)
            reactionStore.reconcileReactionWrites()
            for file in attachments { uploadedAttachmentIDs[file.id] = nil }
            return message.id
        }
        if let id {
            focusedMessageID = id
            followsFocusedMessageToLatest = true
        }
    }

    func edit(_ message: Message, content: String) async -> Bool {
        let updated = await timeline.mutate(.edit(message, content), canPost: canPost,
                                            expired: { onExpiredSession?() }, prepare: prepareDisplay) {
            if channel.encrypted == true {
                guard !isDowngraded() else { throw MessageEncryptionError.downgraded }
                guard let e2ee, !message.e2eeLegacy else { throw CancellationError() }
                try await e2ee.edit(message, body: content, mentions: encryptedMentions(content))
                return nil
            }
            return try await client.edit(id: message.id, content: content)
        }
        if updated, channel.encrypted != true {
            forwardedMessages?.messageChanged(message.id)
            reactionStore.reconcileReactionWrites()
        }
        return updated
    }

    @discardableResult
    func delete(_ message: Message) async -> Bool {
        let deleted = await timeline.mutate(.delete(message), canPost: canPost, expired: { onExpiredSession?() }) {
            try await client.delete(id: message.id)
            return nil
        }
        if deleted { forwardedMessages?.messageChanged(message.id) }
        return deleted
    }

    func markRead(through messageID: String) async {
        await timeline.markRead(through: messageID, history: viewingHistory || openingHistory,
                                allowed: { active && !blocked && !isPublicPreview },
                                expired: { onExpiredSession?() }, didRead: { onRead?() }) {
            try await client.markRead(channelID: channel.id, messageID: messageID)
        }
    }

    var needsAttachmentStream: Bool {
        active && !blocked && channel.encrypted != true && messages.contains { $0.display_data == nil }
    }

    func hasReadableNotificationContent(_ message: Message, bodyVisible: Bool = true,
                                        forwardIDs: [String] = [], viewedForwards: Set<String> = []) -> Bool {
        if !message.content.isEmpty || !attachments(for: message).isEmpty { return bodyVisible }
        if message.forwarded_message_ids?.isEmpty == false {
            return !forwardIDs.isEmpty && forwardIDs.allSatisfy(viewedForwards.contains)
        }
        return bodyVisible && MessageLinks.emptyBodyLabel(message) != nil
    }

    func attachments(for message: Message) -> [MessageAttachment] {
        if channel.encrypted == true, message.epoch != nil, message.ciphertext == nil { return [] }
        // 暗号化メッセージは、復号した結果（`display_data`）だけを使い、サーバーの添付の行は使わない。
        if message.ciphertext != nil { return message.display_data?.attachments ?? [] }
        return message.display_data?.attachments ?? fallbackAttachments[message.id] ?? []
    }

    private func clearAttachments() {
        attachmentGeneration = UUID()
        fallbackAttachments = [:]
        attachmentSyncError = nil
    }

    func runAttachments() async {
        let epoch = UUID()
        attachmentGeneration = epoch
        while needsAttachmentStream, !Task.isCancelled, attachmentGeneration == epoch {
            do {
                try await client.observeAttachments(channelID: channel.id) { values in
                    guard self.needsAttachmentStream, !Task.isCancelled, self.attachmentGeneration == epoch else { return }
                    self.fallbackAttachments = Dictionary(grouping: values ?? [], by: { $0.message_id ?? "" })
                    self.attachmentSyncError = nil
                }
                try Task.checkCancellation()
                throw ZooError.invalidResponse
            } catch {
                guard needsAttachmentStream, !Task.isCancelled, attachmentGeneration == epoch else { return }
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                if case ZooError.rejected(let status, _) = error, status == 403 || status == 404 { revokeAccess(); return }
                attachmentSyncError = "添付の更新を取得できません。再試行しています。"
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
    }

    func releaseHistory() {
        guard channel.encrypted == true else { return }
        // 閉じた暗号化会話に取得済みの履歴を蓄積させず、送信中の処理と下書きは維持する。
        streamGeneration = UUID()
        feedMemory.reset()
        history.reset()
        showingCachedMessages = false; feedSettled = true; loading = true
        syncError = nil; focusedMessageID = nil
        timeline.send(action: .clear(keepingWrites: true))
        clearAttachments()
        clearReactions()
    }

    func shutdown() {
        feedMemory.reset()
        active = false
        typing.stop()
        onAccessRevoked?()
        clearAttachments()
        clearDraftAttachments()
        clearReactions()
        streamGeneration = UUID()
        accessGeneration = UUID()
        timeline.send(action: .clear(keepingWrites: false))
        focusedMessageID = nil
    }
}

typealias ReactionGroup = ZooCore.ReactionGroup
extension MessageReaction: ChatReactionRow {}

extension ConversationStore {
    var reactionResyncTicket: UUID? { reactionStore.reactionResyncTicket }

    var needsReactionStream: Bool {
        active && !blocked && channel.encrypted != true && messages.contains { $0.display_data?.reactions == nil }
    }

    func canReact(to messageID: String) -> Bool { reactionStore.canReact(to: messageID, canPost: canPost) }
    func reactionError(for messageID: String) -> String? { reactionStore.reactionError(for: messageID) }

    func reactionUserIDs(messageID: String, emoji: String) -> [String] {
        reactionStore.reactionUserIDs(messageID: messageID, emoji: emoji)
    }

    func reactions(for messageID: String) -> [ReactionGroup] { reactionStore.reactions(for: messageID) }

    func isReactionPending(messageID: String, emoji: String) -> Bool {
        reactionStore.isReactionPending(messageID: messageID, emoji: emoji)
    }

    func toggleReaction(messageID: String, emoji: String) async {
        await reactionStore.toggleReaction(messageID: messageID, emoji: emoji, canPost: canPost, add: { value in
            try await client.addReaction(messageID: messageID, emoji: value)
        }, remove: { value in
            try await client.removeReaction(messageID: messageID, emoji: value)
        }, expired: { onExpiredSession?() }, added: { onReactionAdded?($0) })
    }

    func runReactions() async {
        guard !Task.isCancelled, needsReactionStream else { return }
        let epoch = UUID()
        reactionStreamGeneration = epoch
        defer {
            if epoch == reactionStreamGeneration { reactionStore.receive(nil); reactionSyncError = nil }
        }
        var delay = 2
        while needsReactionStream, !Task.isCancelled, epoch == reactionStreamGeneration {
            do {
                var writesAtStart = reactionStore.reactionWrites
                try await client.observeReactions(channelID: channel.id) { snapshot in
                    guard self.needsReactionStream, !Task.isCancelled, epoch == self.reactionStreamGeneration else { return }
                    self.reactionStore.receive(snapshot)
                    if snapshot != nil { self.reactionStore.acceptFreshSnapshot(&writesAtStart, isFallback: true) }
                    self.reactionSyncError = nil
                    delay = 2
                }
                throw ZooError.invalidResponse
            } catch {
                guard needsReactionStream, !Task.isCancelled, !(error is CancellationError), epoch == reactionStreamGeneration else { return }
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                if case ZooError.rejected(let status, _) = error, status == 403 || status == 404 {
                    revokeAccess()
                    return
                }
                reactionStore.receive(nil)
                reactionSyncError = "スタンプを取得できません。接続を確認して再試行しています。"
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    private func clearReactions() {
        reactionStreamGeneration = UUID()
        reactionStore.reset()
        reactionSyncError = nil
    }
}
