import Foundation
import Testing
import ZooCore

@MainActor
@Suite("会話とスレッドの操作")
struct ChatTests {
    private struct File: ChatFile, Equatable {
        let id = UUID()
        var isSensitive = false
    }

    private struct Post: ChatRow {
        let id: String
        var user_id = "me"
        var channel_id = "general"
        var parent_id: String?
        var content = "本文"
        var date: Date? = Date(timeIntervalSince1970: 1)
        var updatedDate: Date? = Date(timeIntervalSince1970: 1)
        var deleted_at: String?
        func retainingDisplay(from remote: Post?) -> Post { self }
    }

    private struct Reaction: ChatReactionRow {
        let id: String
        let message_id: String
        let user_id: String
        let emoji: String
        var created_at: String?
    }

    @Test("送信済みか不明な下書きの再送と、送信中の追記を区別する")
    func retry() async throws {
        let composer = ChatComposer<File>(limit: 2)
        let file = File()
        await composer.addFiles(count: 1, parentID: "p", canPost: true) { [file] }
        composer.send(action: .change("本流", parentID: nil))
        composer.send(action: .change("スレッド", parentID: "p"))
        var attempts: [String] = []
        for _ in 0..<2 {
            let failed = await composer.submit(parentID: "p", canPost: true, expired: {}) { post in
                attempts.append(post.id)
                composer.attempted(post)
                throw ZooError.invalidResponse
            }
            #expect(failed == nil && composer.errors["p"] != nil && composer.sending.isEmpty)
        }
        #expect(attempts.count == 2 && Set(attempts).count == 1)
        composer.send(action: .sensitive(file.id, true, parentID: "p"))
        let success = await composer.submit(parentID: "p", canPost: true, expired: {}) { post in
            #expect(!attempts.contains(post.id))
            #expect(post.invalidated == [file.id])
            #expect(post.files.first?.isSensitive == true)
            composer.send(action: .change("次の返信", parentID: "p"))
            #expect(composer.send(action: .remove(file.id, parentID: "p")) == false)
            return post.id
        }
        #expect(success != nil && composer.errors["p"] == nil && composer.files["p"]?.isEmpty == true)
        #expect(composer.drafts == ["root": "本流", "p": "次の返信"])
    }

    @Test("アクセス権の再確認では本文の送信 ID を保ち、ログアウト後は再利用しない", arguments: [true, false])
    func retryAfterReset(keepText: Bool) async {
        let composer = ChatComposer<File>(limit: 1)
        composer.send(action: .change("再送", parentID: nil))
        var first: String?
        _ = await composer.submit(parentID: nil, canPost: true, expired: {}) { post in
            first = post.id
            composer.attempted(post)
            throw ZooError.invalidResponse
        }
        composer.send(action: .reset(keepText: keepText))
        composer.send(action: .change("再送", parentID: nil))
        let second = await composer.submit(parentID: nil, canPost: true, expired: {}) { $0.id }
        #expect(first != nil && second != nil)
        #expect((first == second) == keepText)
    }

    @Test("権限喪失とログアウトの後に届く添付や送信結果を捨てる")
    func invalidation() async {
        let composer = ChatComposer<File>(limit: 1)
        composer.send(action: .change("下書き", parentID: nil))
        await composer.addFiles(count: 1, parentID: nil, canPost: true) {
            composer.send(action: .reset(keepText: true))
            return [File()]
        }
        #expect(composer.files.isEmpty && composer.importing.isEmpty)
        let result = await composer.submit(parentID: nil, canPost: true, expired: {}) { post in
            composer.send(action: .reset(keepText: false))
            return post.id
        }
        #expect(result == nil && composer.drafts.isEmpty)
        await composer.addFiles(count: 1, parentID: nil, canPost: true) { [File(), File()] }
        #expect(composer.files.isEmpty && composer.errors["root"] != nil)
    }

    @Test("親が遅れて届く返信、編集と削除の古い同期結果、別会話の混入")
    func timeline() async {
        let timeline = ChatTimeline<Post>(channelID: "general", userID: "me")
        let root = Post(id: "1")
        let reply = Post(id: "2", user_id: "other", parent_id: "1")
        timeline.send(action: .snapshot([reply, Post(id: "3", channel_id: "other")]))
        #expect(timeline.roots == [reply])
        timeline.send(action: .snapshot([reply, root]))
        #expect(timeline.roots == [root] && timeline.replies["1"] == [reply])
        let denied = await timeline.mutate(.delete(reply), canPost: true, expired: {}) {
            Issue.record("他人の投稿を削除した")
            return nil
        }
        #expect(!denied)
        let edited = Post(id: "1", content: "変更済み", updatedDate: Date(timeIntervalSince1970: 2))
        _ = await timeline.mutate(.edit(root, edited.content), canPost: true, expired: {}) { edited }
        timeline.send(action: .snapshot([root, reply]))
        #expect(timeline.roots == [edited])
        _ = await timeline.mutate(.delete(edited), canPost: true, expired: {}) { nil }
        timeline.send(action: .snapshot([]))
        timeline.send(action: .snapshot([root, reply]))
        #expect(timeline.roots == [reply])
        timeline.send(action: .snapshot([root, reply]))
    }

    @Test("履歴のページ要求を重ねず、履歴表示中の既読を抑止する")
    func pagination() async {
        let history = ChatHistory()
        history.receive(windows: ["root": MessageWindow(limit: 50)], fromCache: false, hasMessages: true, info: nil, generation: 0)
        history.loadOlder(parentID: nil, allowed: true)
        history.loadOlder(parentID: nil, allowed: true)
        #expect(history.loadingOlder && history.feedDemand.windows["root"]?.limit == 100)
        history.receive(windows: ["root": MessageWindow(limit: 100)], fromCache: false, hasMessages: true, info: nil, generation: 0)
        #expect(!history.loadingOlder && history.historyRevision == 1)
        history.openHistory(around: "post", createdAt: "2026-01-01", allowed: true)
        history.receive(windows: [:], fromCache: false, hasMessages: true,
                        info: MessageHistoryInfo(hasOlder: true, hasNewer: true, olderDone: 0, newerDone: 0), generation: 1)
        let timeline = ChatTimeline<Post>(channelID: "general", userID: "me")
        await timeline.markRead(through: "post", history: history.viewingHistory, allowed: { true },
                                expired: {}, didRead: {}) { Issue.record("履歴表示中に既読を保存した") }
        #expect(timeline.lastReadID == nil)
        history.closeHistory()
        history.receive(windows: [:], fromCache: false, hasMessages: true, info: nil, generation: 0)
        #expect(history.historyCloseEpoch == 1 && !history.viewingHistory)
    }

    @Test("スタンプの別名と重複をまとめ、同期の遅れで解除直後に再表示しない")
    func reactions() async {
        let first = Reaction(id: "1", message_id: "m", user_id: "me", emoji: ":花:")
        let second = Reaction(id: "2", message_id: "m", user_id: "other", emoji: "🌸")
        let store = ChatReactions<Reaction>(userID: "me", contains: { $0 == "m" }, embedded: { _ in nil },
                                            canonical: { $0 == ":花:" ? "🌸" : $0 })
        store.receive([first, second, second])
        #expect(store.reactions(for: "m") == [ReactionGroup(emoji: "🌸", count: 2, isMine: true)])
        await store.toggleReaction(messageID: "m", emoji: "🌸", canPost: true,
                                   add: { _ in throw ZooError.invalidResponse },
                                   remove: { #expect($0 == ":花:") }, expired: {}, added: { _ in })
        store.receive([first, second])
        #expect(store.reactions(for: "m") == [ReactionGroup(emoji: "🌸", count: 1, isMine: false)])
        store.receive([second])
        #expect(store.reactionResyncTicket == nil)
    }
}
