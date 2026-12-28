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
    let id: String
    let timeline: ChatTimeline<PreviewPost>
    let composer: ChatComposer<PreviewFile>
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

    init(channelID: String, messageIDs: PreviewMessageIDs) {
        id = channelID
        self.messageIDs = messageIDs
        let timeline = ChatTimeline<PreviewPost>(channelID: channelID, userID: "me")
        self.timeline = timeline
        composer = ChatComposer(limit: 10, nextID: { messageIDs.next(.post) })
        reactions = ChatReactions(userID: "me", contains: { timeline.byID[$0] != nil }, embedded: { _ in [] })
        func message(_ id: String, _ text: String, _ index: Int, parent: String? = nil) -> PreviewPost {
            PreviewPost(id: id, channel_id: channelID, user_id: "sakura", content: text,
                        date: Date(timeIntervalSince1970: Double(index)), parent_id: parent)
        }
        let parent = "22222222-2222-4222-8222-222222222222"
        var label = Component(type: ComponentType.label)
        label.inner = Component(type: ComponentType.textInput, fields: ["custom_id": .string("comment")])
        form = ComponentInteraction(document: ComponentDocument(flags: 0, components: [label]),
            target: .init(appID: "app-1", messageID: parent, channelID: channelID), client: app) { urls, _ in
            (urls.indices.map { "file-\($0)" }, urls.map(\.lastPathComponent))
        }
        switch channelID {
        case "11111111-1111-4111-8111-111111111111":
            timeline.send(action: .snapshot([
                message(parent, "会議の資料です。", 1),
                message("preview-m1", "会議の資料を共有します。:stamp: お願いします。", 3),
                message("77777777-7777-4777-8777-777777777777", "返信です。資料を確認しました。", 2, parent: parent)
            ]))
        case "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa":
            timeline.send(action: .snapshot([message("dm-1", "こんにちは。", 1)]))
        default: hasOlder = false
        }
        receiveHistory()
    }

    func receiveHistory() {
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

    func post(parentID: String?, canPost: Bool, encrypted: Bool) async {
        _ = await composer.submit(parentID: parentID, canPost: canPost, expired: {}) { post in
            self.composer.attempted(post)
            let date = (self.timeline.messages.last?.date ?? Date(timeIntervalSince1970: 0)).addingTimeInterval(1)
            self.timeline.send(action: .posted(PreviewPost(id: post.id, channel_id: self.id, user_id: "me",
                content: post.content, date: date, parent_id: parentID, files: post.files, encrypted: encrypted)))
            return post.id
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

    func revoke(_ id: String) { conversations[id] = nil }

    private var conversations: [String: PreviewConversation] = [:]

    private func conversation(_ id: String) -> PreviewConversation {
        if let current = conversations[id] { return current }
        let chat = PreviewConversation(channelID: id, messageIDs: messageIDs)
        chat.reactions.canonicalEmoji = catalog.canonical
        conversations[id] = chat
        return chat
    }

    func draft(channelID: String) -> String { conversation(channelID).composer.drafts["root"] ?? "" }

    func shortcut(channelID: String, content: String, draft: Bool) async throws {
        let chat = conversation(channelID)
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
        let timeline = conversation(channelID).timeline
        return timeline.roots.filter { canPost || timeline.replies[$0.id]?.isEmpty == false }.map(\.id)
    }

    func node(_ base: Node, channel: Channel, parentID: String?, locked: Bool, canPost: Bool,
              forwardTargets: [String], onParentDeleted: @escaping () -> Void) -> Node {
        let channelID = channel.id
        let chat = conversation(channelID)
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
        let reading: [Operation] = directory.isJoined(channelID) ? [
            Operation("markRead", ["messageID": "string"], choices: selection) { (input: Target) in
                await self.directory.markRead(in: channelID, through: input.messageID,
                    history: history.viewingHistory || history.openingHistory, timeline: timeline)
            }
        ] : []
        let historyState = HistoryState(messages: posts, order: order, readThrough: timeline.lastReadID,
            viewingHistory: history.viewingHistory, hasOlder: history.hasOlder(parentID: parentID), hasNewer: history.historyHasNewer)
        let list = base.adding(state: historyState, actions: reading + [
            Operation("openHistory", ["messageID": "string"], choices: selection) { (input: Target) in
                guard let date = timeline.byID[input.messageID]?.date else { return }
                history.openHistory(around: input.messageID, createdAt: date.ISO8601Format(), allowed: parentID == nil)
                chat.receiveHistory()
            },
            Operation("closeHistory") { history.closeHistory(); chat.receiveHistory() },
            Operation("loadOlder") {
                history.selectFeed(parentID: parentID, focusedMessageID: nil)
                chat.loadOlder(parentID: parentID)
            },
            Operation("loadNewer") { history.loadNewer(allowed: parentID == nil); chat.receiveHistory() }
        ])
        if locked {
            return list.adding(state: ["encryptionLocked": true, "canSend": false])
        }
        let postedFiles = visible.flatMap(\.files)
        let state = State(draft: composer.drafts[key] ?? "", canSend: composer.canSend(parentID: parentID, canPost: canPost),
            files: files, sendError: composer.errors[key], typing: chat.typing[key],
            revealedFileIDs: postedFiles.filter { chat.display($0.id).revealed }.map { $0.id.uuidString },
            exportedFile: chat.export.exportedFile?.name, saveNotice: chat.export.notice?.message, recentEmoji: recent.values)
        let own = visible.filter { $0.user_id == "me" }
        let editable = own.filter { channel.encrypted != true || $0.encrypted }
        let attachments = ["fileID": files.map { $0.id.uuidString }]
        let forwardable = order.filter(MessageLink.validID)
        let writing: [Operation] = canPost ? [
            Operation("setDraft", ["text": "string"]) { (input: TextInput) in
                composer.send(action: .change(input.text, parentID: parentID))
            },
            Operation("addAttachment", ["name": "string"]) { (input: FileInput) in
                await composer.addFiles(count: 1, parentID: parentID, canPost: canPost) { [try chat.file(named: input.name)] }
            },
            Operation("removeAttachment", ["fileID": "string"], choices: attachments) { (input: Removal) in
                composer.send(action: .remove(input.fileID, parentID: parentID))
            },
            Operation("setSensitive", ["fileID": "string", "sensitive": "boolean"], choices: attachments) { (input: Sensitivity) in
                composer.send(action: .sensitive(input.fileID, input.sensitive, parentID: parentID))
            },
            Operation("sendMessage") {
                await chat.post(parentID: parentID, canPost: canPost, encrypted: channel.encrypted == true)
            },
            Operation("editMessage", ["messageID": "string", "text": "string"], choices: ["messageID": editable.map(\.id)]) { (input: Edit) in
                guard var row = timeline.byID[input.messageID] else { return }
                _ = await timeline.mutate(.edit(row, input.text), canPost: canPost, expired: {}) {
                    row.content = input.text
                    return row
                }
            },
            Operation("deleteMessage", ["messageID": "string"], choices: ["messageID": own.map(\.id)]) { (input: Target) in
                guard let row = timeline.byID[input.messageID] else { return }
                let deleted = await timeline.mutate(.delete(row), canPost: canPost, expired: {}) { nil }
                guard deleted else { return }
                chat.reactions.reconcileReactionWrites()
                if row.id == parentID { onParentDeleted() }
                if row.parent_id == nil { await self.directory.removeThread(row.id) }
            },
            Operation("toggleReaction", ["messageID": "string", "emoji": "string"], choices: selection) { (input: React) in
                await chat.reactions.toggleReaction(messageID: input.messageID, emoji: input.emoji, canPost: canPost,
                    add: { PreviewReaction(id: $0, message_id: input.messageID, emoji: $0) },
                    remove: { _ in }, expired: {}, added: { self.recent.record($0) })
            }
        ] : []
        let result = list.adding(state: state, actions: writing + [
            Operation("forwardMessage", ["messageID": "string", "channelID": "string", "comment": "string"],
                      choices: ["messageID": forwardable, "channelID": forwardTargets]) { (input: Forward) in
                guard let row = timeline.byID[input.messageID],
                      let url = MessageLink.url(serverURL: "https://ui.test.invalid", channelID: channelID,
                                                messageID: row.id, threadID: row.parent_id) else { return }
                let text = MessageLink.forwardContent(url: url, comment: input.comment)
                guard ChatTimeline<PreviewPost>.validContent(text) else { throw InvalidInput(message: "転送する本文が長すぎます。") }
                try await self.shortcut(channelID: input.channelID, content: text, draft: false)
            },
            Operation("receiveTyping", ["name": "string"]) { (input: FileInput) in
                let users = input.name.isEmpty ? [] : [PreviewTyper(id: "sakura", display_name: input.name)]
                chat.typing[key] = ChatTyping<PreviewTyper>.summary(users)
            }
        ])
        let withFiles = attachmentNode(result, chat: chat, files: postedFiles)
        guard order.contains(chat.form.target.messageID ?? ""), canPost else { return withFiles }
        return formNode(withFiles, chat: chat)
    }

    private func attachmentNode(_ base: Node, chat: PreviewConversation, files: [PreviewFile]) -> Node {
        let ids = files.map { $0.id.uuidString }
        let visible = files.filter { chat.display($0.id).canLoad(sensitive: $0.isSensitive) }
        return base.adding(actions: [
            Operation("revealAttachment", ["fileID": "string", "revealed": "boolean"], choices: ["fileID": ids]) { (input: Reveal) in
                chat.display(input.fileID).send(action: .reveal(input.revealed))
            },
            Operation("saveAttachment", ["fileID": "string", "destination": "photos|files"],
                      choices: ["fileID": visible.map { $0.id.uuidString }]) { (input: Save) in
                guard let file = visible.first(where: { $0.id == input.fileID }) else { return }
                chat.export.save(input.destination, allowed: { true }, authorize: {}, download: { file },
                                 write: { _ in }, describe: { _ in nil }, expired: {})
                await chat.export.task?.value
            },
            Operation("dismissExport") { chat.export.dismissFileExport() }
        ])
    }

    private func formNode(_ base: Node, chat: PreviewConversation) -> Node {
        let form = chat.form
        let state = FormState(formValues: form.values.mapValues(\.json), formError: form.error,
                              formSubmission: chat.app.lastAction, formOptions: chat.options)
        return base.adding(state: state, actions: [
            Operation("setFormComment", ["text": "string"]) { (input: TextInput) in form.set("comment", .text(input.text)) },
            Operation("submitForm") { await form.submit() },
            Operation("pressButton") { await form.invoke(actionID: "approve", value: .flag(true)) },
            Operation("searchOptions", ["text": "string"]) { (input: TextInput) in
                chat.options = await form.searchOptions(actionID: "member", query: input.text)?.map(\.label) ?? []
            },
            Operation("uploadFormFile", ["name": "string"]) { (input: FileInput) in
                let file = try chat.file(named: input.name)
                await form.upload(id: "files", urls: [URL(fileURLWithPath: "/").appending(component: file.name)], maximum: 1)
            }
        ])
    }
}
