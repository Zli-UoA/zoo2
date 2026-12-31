import Foundation
import ZooCore

private struct PreviewFile: ChatFile, Equatable, Encodable {
    let id: UUID
    let name: String
    var isSensitive = false
}

private struct PreviewPost: ChatRow {
    var id: String
    let channel_id: String
    let user_id: String
    var content: String
    var date: Date?
    var parent_id: String?
    var updatedDate: Date? { date }
    var deleted_at: String? { nil }
    var files = [PreviewFile]()
    var encrypted = false
    var chatEncryption: ChatRowEncryption { encrypted ? .encrypted : .plaintext }
    func retainingDisplay(from remote: Self?) -> Self { self }
}

private struct PreviewReaction: ChatReactionRow {
    let id: String
    let message_id: String
    let emoji: String
    var user_id: String { "me" }
    var created_at: String? { nil }
}

private struct PreviewTyper: ChatTypingUser {
    var id: String
    var display_name: String
}

@MainActor
private final class PreviewComponentClient: ChatComponentClient {
    var lastAction: [String: JSONValue]?

    func invokeApp(appID: String, body: [String: JSONValue]) async throws -> AppInvokeResult {
        lastAction = body
        return AppInvokeResult(event_id: "event-1", request_id: "options-1")
    }

    func appOptions(appID: String, requestID: String) async throws -> [JSONValue]? {
        [.object(["label": .string("さくら"), "value": .string("sakura")])]
    }
}

// スレッドの参加状態は投稿IDで管理するため、同一セッションの全会話で採番を共有する。
@MainActor
private final class PreviewMessageIDs {
    enum Kind: String { case post, shortcut, older }
    private var counts: [Kind: Int] = [:]

    func next(_ kind: Kind) -> String {
        let number = counts[kind, default: 0] + 1
        counts[kind] = number
        return "\(kind.rawValue)-\(number)"
    }
}

@MainActor
private final class PreviewConversation {
    let session: ChatSession<PreviewPost, PreviewFile>
    var id: String { session.channel.id }
    var timeline: ChatTimeline<PreviewPost> { session.timeline }
    var composer: ChatComposer<PreviewFile> { session.composer }
    private var pendingEdits = [String: PreviewPost]()
    let reactions: ChatReactions<PreviewReaction>
    var typing: [String: String] = [:]
    let history = ChatHistory()
    let app = PreviewComponentClient()
    let form: ComponentInteraction
    let export = ChatAttachmentExport<PreviewFile>()
    var visibility = [UUID: ChatAttachmentVisibility]()
    var options: [String] = []
    var hasOlder = true
    private var fileSequence = 0
    private let messageIDs: PreviewMessageIDs

    init(channel: Channel, messageIDs: PreviewMessageIDs) {
        self.messageIDs = messageIDs
        let channelID = channel.id
        session = ChatSession(channel: channel, userID: "me", limit: 10, nextID: { messageIDs.next(.post) })
        let timeline = session.timeline
        reactions = ChatReactions(userID: "me", contains: { timeline.byID[$0] != nil }, embedded: { _ in [] })
        func message(_ id: String, _ text: String, _ index: Int, parent: String? = nil) -> PreviewPost {
            PreviewPost(id: id, channel_id: channelID, user_id: "sakura", content: text,
                        date: Date(timeIntervalSince1970: Double(index)), parent_id: parent)
        }
        let parent = DirectoryFixture.parent
        var label = Component(type: ComponentType.label)
        label.inner = Component(type: ComponentType.textInput, fields: ["custom_id": .string("comment")])
        form = ComponentInteraction(document: ComponentDocument(flags: 0, components: [label]),
            target: .init(appID: "app-1", messageID: parent, channelID: channelID), client: app) { urls, _ in
            (urls.indices.map { "file-\($0)" }, urls.map(\.lastPathComponent))
        }
        switch channelID {
        case DirectoryFixture.general:
            timeline.send(action: .snapshot([
                message(parent, "会議の資料です。", 1),
                message("preview-m1", "会議の資料を共有します。:stamp: お願いします。", 3),
                message(DirectoryFixture.reply, "返信です。資料を確認しました。", 2, parent: parent)
            ]))
        case DirectoryFixture.dm:
            timeline.send(action: .snapshot([message("dm-1", "こんにちは。", 1)]))
        default: hasOlder = false
        }
        receiveHistory()
    }

    func update(_ channel: Channel) {
        let generation = session.generation
        let previous = timeline.messages
        session.send(action: .update(channel))
        guard generation != session.generation else { return }
        reactions.reset()
        pendingEdits = [:]
        visibility = [:]
        export.dismissFileExport()
        // 本物の購読でも、切り替え前に確定していた平文の投稿は再取得できる。
        if channel.encrypted == true { timeline.send(action: .snapshot(previous)) }
    }

    func prepare(parentID: String?, focusedMessageID: String?, searchItems: [SearchItem], resuming: Bool) {
        let changed = resuming || history.feedDemand.activeParentID != parentID
        history.selectFeed(parentID: parentID, focusedMessageID: focusedMessageID)
        if changed { receiveHistory() }
        // 通常の窓にない検索結果だけを、指定投稿の追加取得として補う。
        guard let focusedMessageID, timeline.byID[focusedMessageID] == nil,
              let item = searchItems.first(where: { $0.channel_id == id && $0.id == focusedMessageID && !$0.isFile }),
              let text = item.snippet else { return }
        let row = PreviewPost(id: item.id, channel_id: id, user_id: item.user_id ?? "sakura", content: text,
                              date: Date(timeIntervalSince1970: 0), parent_id: item.parent_id)
        timeline.send(action: .snapshot([row] + timeline.messages))
    }

    func receiveHistory() {
        if !pendingEdits.isEmpty {
            timeline.send(action: .snapshot(timeline.messages.map { pendingEdits[$0.id] ?? $0 }))
            pendingEdits = [:]
        }
        let demand = history.feedDemand
        let info = demand.historyTarget.map { _ in
            MessageHistoryInfo(hasOlder: demand.historyOlderRequests == 0, hasNewer: demand.historyNewerRequests == 0,
                               olderDone: demand.historyOlderRequests, newerDone: demand.historyNewerRequests)
        }
        let window = MessageWindow(limit: demand.windows["root"]?.limit ?? 50, hasMore: hasOlder)
        history.receive(windows: ["root": window], fromCache: false, hasMessages: true,
                        info: info, generation: info == nil ? 0 : demand.historyGeneration)
    }

    func loadOlder(parentID: String?) {
        history.loadOlder(parentID: parentID, allowed: true)
        guard history.loadingOlder else { return }
        if hasOlder {
            let older = PreviewPost(id: messageIDs.next(.older), channel_id: id, user_id: "sakura", content: "以前の投稿です。",
                                    date: Date(timeIntervalSince1970: 0))
            timeline.send(action: .snapshot([older] + timeline.messages))
            hasOlder = false
        }
        receiveHistory()
    }

    func display(_ id: UUID) -> ChatAttachmentVisibility {
        if let state = visibility[id] { return state }
        let state = ChatAttachmentVisibility()
        visibility[id] = state
        return state
    }

    func file(named name: String) throws -> PreviewFile {
        fileSequence += 1
        guard let id = UUID(uuidString: String(format: "00000000-0000-4000-8000-%012lld", fileSequence)),
              !name.isEmpty, name.unicodeScalars.count <= 255, !name.contains("/") else {
            throw ZooError.auth("ファイル名を確認してください。")
        }
        return PreviewFile(id: id, name: name)
    }

    @discardableResult
    func send(action: ChatSession<PreviewPost, PreviewFile>.Write, access: ChatAccess) async -> String? {
        await session.send(action: action, joined: access.joined, encryptionReady: access.encryptionReady, expired: {}) { request in
            switch request {
            case .post(let post, let encrypted):
                self.composer.attempted(post)
                let date = (self.timeline.messages.last?.date ?? Date(timeIntervalSince1970: 0)).addingTimeInterval(1)
                let row = PreviewPost(id: post.id, channel_id: self.id, user_id: "me", content: post.content,
                                      date: date, parent_id: post.parentID, files: post.files, encrypted: encrypted)
                if encrypted { self.timeline.send(action: .snapshot(self.timeline.messages + [row])) }
                return row
            case .edit(var row, let text, let encrypted):
                row.content = text
                if encrypted { self.pendingEdits[row.id] = row }
                return row
            case .delete(let row):
                self.pendingEdits[row.id] = nil
                return nil
            }
        }
    }
}

@MainActor
final class ChatHarness {
    private struct TextInput: Decodable { let text: String }
    private struct FileInput: Decodable { let name: String }
    private struct Removal: Decodable { let fileID: UUID }
    private struct Sensitivity: Decodable { let fileID: UUID; let sensitive: Bool }
    private struct Target: Decodable { let messageID: String }
    private struct Edit: Decodable { let messageID: String; let text: String }
    private struct React: Decodable { let messageID: String; let emoji: String }
    private struct Forward: Decodable { let messageID: String; let channelID: String; let comment: String }
    private struct Reveal: Decodable { let fileID: UUID; let revealed: Bool }
    private struct Save: Decodable { let fileID: UUID; let destination: ChatAttachmentExport<PreviewFile>.Destination }

    private struct Post: Encodable {
        let text: String?
        let mine: Bool
        let files: [PreviewFile]
        let reactions: [ReactionGroup]
        let replyCount: Int
    }

    private struct HistoryState: Encodable {
        let canPost: Bool
        let blocked: Bool
        let showingCachedMessages: Bool
        let messages: [String: Post]
        let order: [String]
        let readThrough: String?
        let viewingHistory: Bool
        let hasOlder: Bool
        let hasNewer: Bool
    }

    private struct State: Encodable {
        let draft: String
        let canSend: Bool
        let files: [PreviewFile]
        let sendError: String?
        let typing: String?
        let revealedFileIDs: [String]
        let exportedFile: String?
        let saveNotice: String?
        let recentEmoji: [String]
    }

    private struct FormState: Encodable {
        let formValues: [String: JSONValue]
        let formError: String?
        let formSubmission: [String: JSONValue]?
        let formOptions: [String]
    }

    private let messageIDs = PreviewMessageIDs()
    private let recent = ChatRecentEmoji([])
    private let directory: DirectoryHarness
    private var catalog: EmojiCatalog { directory.emojiCatalog }

    init(directory: DirectoryHarness) { self.directory = directory }

    private var conversations: [String: PreviewConversation] = [:]
    private var active = true
    private weak var visibleConversation: PreviewConversation?

    func revoke(_ id: String) {
        conversations.removeValue(forKey: id)?.session.send(action: .shutdown)
    }

    func shutdown() {
        active = false
        for chat in conversations.values { chat.session.send(action: .shutdown) }
        conversations = [:]
    }

    func channelDidChange(_ channel: Channel) { conversations[channel.id]?.update(channel) }

    func suspend() { visibleConversation = nil }

    func prepare(channel: Channel, parentID: String?, focusedMessageID: String?, searchItems: [SearchItem]) {
        let chat = conversation(channel)
        chat.update(channel)
        chat.prepare(parentID: parentID, focusedMessageID: focusedMessageID, searchItems: searchItems,
                     resuming: visibleConversation !== chat)
        visibleConversation = chat
    }

    func access(channel: Channel, encryptionReady: Bool) -> ChatAccess {
        conversation(channel).session.access(joined: directory.isJoined(channel.id), encryptionReady: encryptionReady)
    }

    private var forwarding: ChatForwarding {
        ChatForwarding(active: active, user: directory.user, serverURL: "https://ui.test.invalid",
                       joined: directory.isJoined, encrypted: { [weak self] channel in
            self?.conversations[channel.id]?.timeline.messages.contains(where: \.encrypted) == true
        })
    }

    private func conversation(_ channel: Channel) -> PreviewConversation {
        if let current = conversations[channel.id] { return current }
        let chat = PreviewConversation(channel: channel, messageIDs: messageIDs)
        chat.reactions.canonicalEmoji = catalog.canonical
        conversations[channel.id] = chat
        return chat
    }

    func draft(channelID: String) -> String { conversations[channelID]?.composer.drafts["root"] ?? "" }

    func shortcut(channelID: String, content: String, draft: Bool) async throws {
        guard let channel = directory.channel(id: channelID) else { throw ZooError.invalidConfiguration }
        let chat = conversation(channel)
        if draft {
            if !content.isEmpty { chat.composer.send(action: .change(content, parentID: nil)) }
        } else {
            // ショートカットからの送信は、アプリで編集中の下書きや添付と独立させる。
            let date = (chat.timeline.messages.last?.date ?? Date(timeIntervalSince1970: 0)).addingTimeInterval(1)
            chat.timeline.send(action: .posted(PreviewPost(id: messageIDs.next(.shortcut), channel_id: channelID,
                user_id: "me", content: content, date: date)))
        }
    }

    func parentIDs(channelID: String, canPost: Bool) -> [String] {
        guard let timeline = conversations[channelID]?.timeline else { return [] }
        return timeline.roots.filter { canPost || timeline.replies[$0.id]?.isEmpty == false }.map(\.id)
    }

    func node(_ base: Node, channel: Channel, parentID: String?, access: ChatAccess,
              onParentDeleted: @escaping () -> Void) -> Node {
        let locked = access.locked
        let canPost = access.canPost
        let channelID = channel.id
        let chat = conversation(channel)
        let timeline = chat.timeline
        let composer = chat.composer
        let key = ChatComposer<PreviewFile>.key(parentID)
        let files = composer.files[key] ?? []
        let visible = parentID.map { id in
            [timeline.byID[id]].compactMap { $0 } + (timeline.replies[id] ?? [])
        } ?? timeline.roots
        let posts = Dictionary(uniqueKeysWithValues: visible.map { row in
            let hidden = locked && row.encrypted
            return (row.id, Post(text: hidden ? nil : row.content, mine: row.user_id == "me", files: hidden ? [] : row.files,
                reactions: chat.reactions.reactions(for: row.id), replyCount: timeline.replies[row.id]?.count ?? 0))
        })
        let order = visible.map(\.id)
        let history = chat.history
        let selection = ["messageID": order]
        let historyState = HistoryState(canPost: canPost, blocked: access.blocked, showingCachedMessages: access.showingCachedMessages,
            messages: posts, order: order, readThrough: timeline.lastReadID, viewingHistory: history.viewingHistory,
            hasOlder: history.hasOlder(parentID: parentID), hasNewer: history.historyHasNewer)
        let list = base.adding(state: historyState, actions: [
            Operation("markRead", ["messageID": "string"], choices: selection, enabled: access.canMarkRead) { (input: Target) in
                await self.directory.markRead(in: channelID, through: input.messageID,
                    history: history.viewingHistory || history.openingHistory, timeline: timeline)
            },
            Operation("openHistory", ["messageID": "string"], choices: selection, enabled: parentID == nil && history.canOpenHistory) { (input: Target) in
                guard let date = timeline.byID[input.messageID]?.date else { return }
                history.openHistory(around: input.messageID, createdAt: date.ISO8601Format(), allowed: parentID == nil)
                chat.receiveHistory()
            },
            Operation("closeHistory", enabled: !history.canOpenHistory) { history.closeHistory(); chat.receiveHistory() },
            Operation("loadOlder", enabled: history.canLoadOlder(parentID: parentID)) {
                history.selectFeed(parentID: parentID, focusedMessageID: nil)
                chat.loadOlder(parentID: parentID)
            },
            Operation("loadNewer", enabled: parentID == nil && history.canLoadNewer) { history.loadNewer(allowed: parentID == nil); chat.receiveHistory() }
        ])
        let postedFiles = visible.flatMap(\.files)
        let canSend = composer.canSend(parentID: parentID, canPost: canPost)
        let content: Node
        if locked {
            content = list.adding(state: ["encryptionLocked": true, "canSend": false])
        } else {
            let state = State(draft: composer.drafts[key] ?? "", canSend: canSend,
                files: files, sendError: composer.errors[key], typing: chat.typing[key],
                revealedFileIDs: postedFiles.filter { chat.display($0.id).revealed }.map { $0.id.uuidString },
                exportedFile: chat.export.exportedFile?.name, saveNotice: chat.export.notice?.message, recentEmoji: recent.values)
            content = list.adding(state: state)
        }
        let own = visible.filter { access.canDelete($0) }
        let editable = own.filter { access.canEdit($0) }
        let attachments = ["fileID": files.map { $0.id.uuidString }]
        let forwarding = forwarding
        let forwardable = visible.filter { forwarding.url(for: $0, in: access) != nil }.map(\.id)
        let forwardTargets = directory.channels.filter { forwarding.canForward(to: $0) }.map(\.id)
        let result = content.adding(actions: [
            Operation("setDraft", ["text": "string"], enabled: canPost) { (input: TextInput) in
                composer.send(action: .change(input.text, parentID: parentID))
            },
            Operation("addAttachment", ["name": "string"], enabled: canPost) { (input: FileInput) in
                await composer.addFiles(count: 1, parentID: parentID, canPost: canPost) { [try chat.file(named: input.name)] }
            },
            Operation("removeAttachment", ["fileID": "string"], choices: attachments, enabled: canPost) { (input: Removal) in
                composer.send(action: .remove(input.fileID, parentID: parentID))
            },
            Operation("setSensitive", ["fileID": "string", "sensitive": "boolean"], choices: attachments, enabled: canPost) { (input: Sensitivity) in
                composer.send(action: .sensitive(input.fileID, input.sensitive, parentID: parentID))
            },
            Operation("sendMessage", enabled: canSend) {
                await chat.send(action: .post(parentID: parentID), access: access)
            },
            Operation("editMessage", ["messageID": "string", "text": "string"],
                      choices: ["messageID": editable.map(\.id)], enabled: canPost) { (input: Edit) in
                guard let row = timeline.byID[input.messageID] else { return }
                await chat.send(action: .edit(row, input.text), access: access)
            },
            Operation("deleteMessage", ["messageID": "string"],
                      choices: ["messageID": own.map(\.id)], enabled: canPost) { (input: Target) in
                guard let row = timeline.byID[input.messageID],
                      await chat.send(action: .delete(row), access: access) != nil else { return }
                chat.reactions.reconcileReactionWrites()
                if row.id == parentID { onParentDeleted() }
                if row.parent_id == nil { await self.directory.removeThread(row.id) }
            },
            Operation("toggleReaction", ["messageID": "string", "emoji": "string"], choices: selection, enabled: canPost) { (input: React) in
                await chat.reactions.toggleReaction(messageID: input.messageID, emoji: input.emoji, canPost: canPost,
                    add: { PreviewReaction(id: $0, message_id: input.messageID, emoji: $0) },
                    remove: { _ in }, expired: {}, added: { self.recent.record($0) })
            },
            Operation("forwardMessage", ["messageID": "string", "channelID": "string", "comment": "string"],
                      choices: ["messageID": forwardable, "channelID": forwardTargets],
                      enabled: forwarding.canForward(from: access)) { (input: Forward) in
                try await self.forwarding.send(action: .forward(messageID: input.messageID, to: input.channelID, comment: input.comment),
                                               in: access, message: { timeline.byID[$0] }, channels: self.directory.channels) { target, text in
                    try await self.shortcut(channelID: target, content: text, draft: false)
                }
            },
            Operation("receiveTyping", ["name": "string"], enabled: !locked) { (input: FileInput) in
                let users = input.name.isEmpty ? [] : [PreviewTyper(id: "sakura", display_name: input.name)]
                chat.typing[key] = ChatTyping<PreviewTyper>.summary(users)
            }
        ])
        let withFiles = attachmentNode(result, chat: chat, files: postedFiles, enabled: !locked)
        return formNode(withFiles, chat: chat, enabled: canPost && order.contains(chat.form.target.messageID ?? ""))
    }

    private func attachmentNode(_ base: Node, chat: PreviewConversation, files: [PreviewFile], enabled: Bool) -> Node {
        let ids = files.map { $0.id.uuidString }
        let visible = files.filter { chat.display($0.id).canLoad(sensitive: $0.isSensitive) }
        return base.adding(actions: [
            Operation("revealAttachment", ["fileID": "string", "revealed": "boolean"], choices: ["fileID": ids], enabled: enabled) { (input: Reveal) in
                chat.display(input.fileID).send(action: .reveal(input.revealed))
            },
            Operation("saveAttachment", ["fileID": "string", "destination": "photos|files"],
                      choices: ["fileID": visible.map { $0.id.uuidString }], enabled: enabled) { (input: Save) in
                guard let file = visible.first(where: { $0.id == input.fileID }) else { return }
                chat.export.save(input.destination, allowed: { true }, authorize: {}, download: { file },
                                 write: { _ in }, describe: { _ in nil }, expired: {})
                await chat.export.task?.value
            },
            Operation("dismissExport", enabled: enabled) { chat.export.dismissFileExport() }
        ])
    }

    private func formNode(_ base: Node, chat: PreviewConversation, enabled: Bool) -> Node {
        let form = chat.form
        let state = FormState(formValues: form.values.mapValues(\.json), formError: form.error,
                              formSubmission: chat.app.lastAction, formOptions: chat.options)
        let content = enabled ? base.adding(state: state) : base
        return content.adding(actions: [
            Operation("setFormComment", ["text": "string"], enabled: enabled) { (input: TextInput) in form.set("comment", .text(input.text)) },
            Operation("submitForm", enabled: enabled) { await form.submit() },
            Operation("pressButton", enabled: enabled) { await form.invoke(actionID: "approve", value: .flag(true)) },
            Operation("searchOptions", ["text": "string"], enabled: enabled) { (input: TextInput) in
                chat.options = await form.searchOptions(actionID: "member", query: input.text)?.map(\.label) ?? []
            },
            Operation("uploadFormFile", ["name": "string"], enabled: enabled) { (input: FileInput) in
                let file = try chat.file(named: input.name)
                await form.upload(id: "files", urls: [URL(fileURLWithPath: "/").appending(component: file.name)], maximum: 1)
            }
        ])
    }
}
