import Foundation
import Testing
@testable import Zoo

@MainActor @Suite("転送元メッセージ", .timeLimit(.minutes(1)))
struct ForwardedMessageTests {
    @Test("DM作成直後は一覧を再取得せずに平文のDMだけを転送先に選べる", arguments: [false, true])
    func newlyCreatedDM(encrypted: Bool) async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let peer = UUID().uuidString.lowercased()
        let dm = try await client.directMessage(userIDs: [peer], encrypted: encrypted)
        #expect(dm.posting_policy == nil)
        workspace.addAndOpen(dm, members: [peer, client.currentUser.id])
        let added = try #require(workspace.channels.first { $0.id == dm.id })
        #expect(added.posting_policy == "members")
        #expect(workspace.canForward(to: added) == !encrypted)

        var restricted = dm
        restricted.posting_policy = "managers"
        workspace.addAndOpen(restricted)
        workspace.addAndOpen(dm)
        let reopened = try #require(workspace.channels.first { $0.id == dm.id })
        #expect(reopened.posting_policy == "managers")
        #expect(!workspace.canForward(to: reopened))
    }

    @Test("単件取得で投稿ポリシーが省略されても、一覧の転送権限を保つ", arguments: ["managers", "members"])
    func forwardingPolicyAfterOpeningMessage(policy: String) async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        var channel = try await client.channel(id: "55555555-5555-4555-8555-555555555555")
        workspace.addAndOpen(channel)
        #expect(channel.posting_policy == nil)
        #expect(!workspace.canForward(to: channel))
        channel.posting_policy = policy
        workspace.addAndOpen(channel)
        #expect(await workspace.openMessage(channelID: channel.id, messageID: nil))
        let opened = try #require(workspace.channels.first { $0.id == channel.id })
        #expect(opened.posting_policy == policy)
        #expect(workspace.conversation(for: opened).channel.posting_policy == policy)
        #expect(workspace.canForward(to: opened) == (policy == "members"))
    }

    @Test("転送はリンクとコメントを含む通常投稿を1件送り、参加していないチャンネルと暗号化会話を除外する")
    func forwardAsLink() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        let channel = try #require(workspace.channels.first { $0.id == PreviewChatClient.channelID })
        let conversation = workspace.conversation(for: channel)
        workspace.channelPath = [.channel(channel.id)]
        let work = Task { await conversation.run() }
        defer { work.cancel() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while conversation.loading, .now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        let id = UUID()
        let sent = try await workspace.forward(in: conversation, messageID: PreviewChatClient.messageID,
                                               to: channel.id, comment: "  共有します  ", requestID: id)
        #expect(sent.id == id.uuidString.lowercased())
        #expect(sent.channel_id == channel.id)
        #expect(sent.parent_id == nil)
        #expect(sent.forwarded_message_ids == nil)
        #expect(sent.content == client.serverURL + "/channels/" + channel.id + "?message=" + PreviewChatClient.messageID + "\n共有します")
        let unjoined = Channel(id: "unjoined", channel_name: "公開", is_private: false, is_dm: false)
        #expect(!workspace.canForward(to: unjoined))
        var encrypted = channel
        encrypted.encrypted = true
        #expect(!workspace.canForward(to: encrypted))
    }

    @Test("元投稿の本文・投稿者・添付と、削除済み・閲覧不可の状態を読み分ける")
    func resolveResponse() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            #expect(request.url?.path == "/api/messages/forwards/resolve")
            #expect(request.httpMethod == "POST")
            let body = try JSONDecoder().decode([String: [String]].self, from: StubProtocol.body(request))
            #expect(body["ids"] == ["a", "b", "c", "d"])
            return (200, [:], Data(#"""
                {"data":{"items":{
                  "a":{"status":"ok","id":"a","user_id":"u","channel_id":"c","channel_name":"開発","is_dm":false,
                       "content":"元投稿の本文","parent_id":"親","created_at":"2026-11-30 09:00:00","has_forwards":true,
                       "author":{"id":"u","display_name":"さくら","user_name":"sakura","is_bot":false},
                       "attachments":[{"id":"f","file_name":"資料.pdf","content_type":"application/pdf"}]},
                  "b":{"status":"deleted"},"c":{"status":"unavailable"},
                  "d":{"status":"ok","id":"d","user_id":"u","channel_id":"dm","is_dm":true,"content":"",
                       "created_at":"2026-11-30 09:00:00","has_forwards":false,"dm_participants":[
                         {"id":"u","display_name":"自分","user_name":"me"},{"id":"v","display_name":"","user_name":"sakura"}]}}},"txid":null}
                """#.utf8))
        }
        let results = try await harness.client.resolveForwards(["a", "b", "c", "d"])
        guard case .message(let source) = results["a"], case .deleted = results["b"], case .unavailable = results["c"]
        else { Issue.record("転送元の状態が応答と一致しません。"); return }
        #expect(source.message.content == "元投稿の本文")
        #expect(source.message.parent_id == "親")
        #expect(source.message.display_data?.author?.name == "さくら")
        #expect(source.message.display_data?.attachments.first?.file_name == "資料.pdf")
        #expect(source.channelLabel == "#開発")
        #expect(source.hasForwards)
        guard case .message(let dm) = results["d"] else { Issue.record("DMの転送元がありません。"); return }
        #expect(dm.channelLabel(for: "u") == "DM（sakura）")
    }

    @Test("同じ転送元を共有し、異なる転送元は100件ずつ取得する")
    func sharedBatches() async throws {
        var batches: [[String]] = []
        let store = ForwardedMessages { ids in
            batches.append(ids)
            return Dictionary(uniqueKeysWithValues: ids.map { ($0, .deleted) })
        }
        defer { store.close() }
        let ids = (1...101).map(String.init)
        let readers = (ids + [ids[0]]).map { id in Task { await store.watch(id) } }
        defer { for reader in readers { reader.cancel() } }
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(5))
        while batches.flatMap({ $0 }).count < ids.count, clock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(batches.allSatisfy { $0.count <= 100 })
        #expect(batches.contains { $0.count > 1 })
        #expect(batches.flatMap { $0 }.sorted() == ids.sorted())
        readers[0].cancel()
        await readers[0].value
        guard case .resolved(.deleted) = store.state(for: ids[0]) else { Issue.record("別の行が表示中の転送元が消えました。"); return }
        for reader in readers { reader.cancel(); await reader.value }
        #expect(store.state(for: ids[0]).isLoading)
    }

    @Test("権限失効や元投稿の変更より前に開始した応答で本文が復活しない", arguments: [false, true])
    func lateResult(localChange: Bool) async throws {
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        var calls = 0
        let store = ForwardedMessages { _ in
            calls += 1
            if calls == 1 {
                started.continuation.yield(())
                for await _ in release.stream { break }
                let message = Message(id: "元のID", user_id: "u", channel_id: "c", content: "変更前", created_at: "")
                return ["id": .message(ForwardSource(message: message, channelLabel: "#開発", hasForwards: false))]
            }
            return ["id": .unavailable]
        }
        defer { store.close(); release.continuation.finish(); started.continuation.finish() }
        let reader = Task { await store.watch("id") }
        defer { reader.cancel() }
        for await _ in started.stream { break }
        if localChange { store.messageChanged("元のID") } else { store.invalidate() }
        release.continuation.finish()
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while store.state(for: "id").isLoading && .now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        guard case .resolved(.unavailable) = store.state(for: "id") else { Issue.record("失効した転送元の応答が残っています。"); return }
        #expect(calls == 2)
    }

    @Test("同じ端末で編集・削除した元投稿を表示中のカードに反映する")
    func localMutations() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        let channel = try #require(workspace.channels.first { $0.id == PreviewChatClient.channelID })
        let conversation = workspace.conversation(for: channel)
        let forwards = workspace.forwardedMessages
        let id = "66666666-6666-4666-8666-666666666666"
        let reader = Task { await forwards.watch(id) }
        defer { reader.cancel() }
        func waitForResult() async throws -> ForwardResolution? {
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while forwards.state(for: id).isLoading, .now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            if case .resolved(let result) = forwards.state(for: id) { return result }
            return nil
        }
        guard case .message(let original) = try await waitForResult() else { Issue.record("元投稿を表示できません。"); return }
        #expect(await conversation.edit(original.message, content: "変更後の本文"))
        #expect(forwards.state(for: id).isLoading)
        guard case .message(let edited) = try await waitForResult() else { Issue.record("編集結果を取得できません。"); return }
        #expect(edited.message.content == "変更後の本文")
        #expect(await conversation.delete(edited.message))
        #expect(forwards.state(for: id).isLoading)
        guard case .unavailable = try await waitForResult() else { Issue.record("削除した元投稿が残っています。"); return }
    }
}
