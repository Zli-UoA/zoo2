import Foundation
import Observation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("チャンネルの退出・復元・メンバー管理")
struct ChannelOperationsTests {
    private let me = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")
    private let peer = Person(id: "44444444-4444-4444-8444-444444444444", user_name: "sakura", display_name: "さくら")
    private let target = Person(id: "99999999-9999-4999-8999-999999999999", user_name: "aoi", display_name: "あおい")
    private var channel: Channel {
        Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "一般", is_private: false, is_dm: false, created_user_id: me.id)
    }

    nonisolated private static func envelope(_ value: some Encodable) throws -> Data {
        let data = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
        return try JSONEncoder().encode(["data": data])
    }

    @Test("メンバー追加・削除・退出の権限をサーバーとそろえる", arguments: ["owner", "admin", "member", "private", "encrypted-outsider", "dm", "archived", "deleted", "deactivated"])
    func permissions(kind: String) {
        var channel = channel
        var actor = me
        if kind != "owner" { channel.created_user_id = peer.id }
        if kind == "admin" { actor.is_admin = true }
        if kind == "private" { channel.is_private = true }
        if kind == "encrypted-outsider" { channel.encrypted = true; actor.is_admin = true }
        if kind == "dm" { channel.is_dm = true }
        if kind == "archived" { channel.archive_at = "2026-11-20T00:00:00Z" }
        if kind == "deleted" { channel.deleted_at = "2026-11-20T00:00:00Z" }
        if kind == "deactivated" { actor.is_deactivated = true }
        #expect(channel.canAddMembers(by: actor, joined: kind != "encrypted-outsider") == ["owner", "admin", "member"].contains(kind))
        #expect(channel.canRemoveMember(target, by: actor) == ["owner", "admin", "encrypted-outsider"].contains(kind))
        #expect(channel.canLeave(by: actor, joined: true) == !["owner", "deleted", "deactivated"].contains(kind))
        #expect(!channel.canLeave(by: actor, joined: false))
        #expect(!channel.canRemoveMember(actor, by: actor))
        #expect(channel.canRemoveMember(peer, by: actor) == (kind == "owner"))
        var admin = target; admin.is_admin = true
        #expect(!channel.canRemoveMember(admin, by: actor))
    }

    @Test("アーカイブ中の退出前に、再参加に必要な解除と招待を案内する", arguments: [false, true])
    func archivedLeaveConfirmation(isPrivate: Bool) {
        var archived = channel
        archived.archive_at = "2026-11-20T00:00:00Z"
        archived.is_private = isPrivate
        let message = archived.leaveConfirmation(peer: nil)
        #expect(message.contains("作成者または管理者によるアーカイブ解除が必要"))
        #expect(message.contains(isPrivate ? "解除後に招待を受けてください" : "ゲストの再参加には、解除後に招待も必要"))
    }

    @Test("閲覧だけでは参加も既読の保存もせず、参加を再試行して成功したときだけ投稿できる")
    func previewAndJoin() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel
        let attempts = Mutex(0)
        harness.stub { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/channels/\(channel.id)/join")
            let count = attempts.withLock { $0 += 1; return $0 }
            return (count == 1 ? 503 : 200, [:], Data())
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel, joined: false)
        let conversation = workspace.conversation(for: channel)
        await conversation.markRead(through: "22222222-2222-4222-8222-222222222222")
        #expect(attempts.withLock { $0 } == 0)
        #expect(!conversation.canPost && !conversation.canCall)
        await #expect(throws: ZooError.self) { try await workspace.joinChannel(channel) }
        #expect(!conversation.canPost && !workspace.joinedChannelIDs.contains(channel.id))
        try await workspace.joinChannel(channel)
        try await workspace.joinChannel(channel)
        #expect(attempts.withLock { $0 } == 2)
        #expect(conversation.canPost && conversation.canCall)
        #expect(workspace.joinedChannelIDs.contains(channel.id))
    }

    @Test("メンバー追加から自分を追加しても、その場で投稿できる")
    func addSelfToChannel() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel
        harness.stub { request in
            #expect(request.httpMethod == "POST" && request.url?.path == "/api/channels/\(channel.id)/users")
            return (200, [:], Data(#"{"data":{}}"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel, joined: false)
        let conversation = workspace.conversation(for: channel)
        try #require(!conversation.canPost)
        try await workspace.changeChannelMember(channel, person: me, adding: true)
        #expect(workspace.joinedChannelIDs.contains(channel.id))
        #expect(workspace.channelMembers[channel.id]?.contains { $0.id == me.id } == true)
        #expect(conversation.canPost)
    }

    @Test("アーカイブ解除を開いている会話へ反映し、下書きを保持する")
    func unarchive() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        var original = channel
        original.archive_at = "2026-11-20T00:00:00Z"
        let archived = original
        var restored = original
        restored.archive_at = nil
        restored.updated_at = "2026-11-20T01:00:00Z"
        let response = restored
        harness.stub { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/channels/\(archived.id)/unarchive")
            return (200, [:], try Self.envelope(response))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(archived)
        let conversation = workspace.conversation(for: archived)
        conversation.drafts["root"] = "保持する下書き"
        try #require(!conversation.canPost)
        try await workspace.unarchiveChannel(archived)
        #expect(conversation.canPost)
        #expect(conversation.drafts["root"] == "保持する下書き")
        #expect(workspace.channels.first?.archive_at == nil)
    }

    @Test("アーカイブ中に取得した参加行が解除後に届いても、投稿欄へ反映する")
    func membershipArrivesAfterUnarchive() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let restored = channel, actor = me
        var archived = restored
        archived.archive_at = "2026-11-20T00:00:00Z"
        let archivedData = try JSONEncoder().encode([archived])
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { request in
            switch request.url?.path {
            case "/api/channels": return (200, [:], archivedData)
            case "/api/channel-read-states": return (200, [:], Data("[]".utf8))
            case "/api/shapes/users":
                return (200, ["electric-handle": "users", "electric-offset": "1_0"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            case "/api/shapes/channel_users":
                started.continuation.yield(())
                var iterator = release.stream.makeAsyncIterator()
                _ = await iterator.next()
                let rows = #"[{"key":"member","value":{"channel_id":"\#(restored.id)","user_id":"\#(actor.id)"},"headers":{"operation":"insert"}},{"headers":{"control":"up-to-date"}}]"#
                return (200, ["electric-handle": "members", "electric-offset": "1_0"], Data(rows.utf8))
            case "/api/users/\(actor.id)": return (200, [:], try JSONEncoder().encode(actor))
            case "/api/channels/\(restored.id)/unarchive": return (200, [:], try Self.envelope(restored))
            default: throw ZooError.invalidResponse
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: actor, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(archived, joined: false)
        let members = Task {
            defer { started.continuation.finish() }
            await workspace.loadMembers(channelID: restored.id)
        }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        await workspace.refresh()
        try #require(workspace.hasLoaded)
        try await workspace.unarchiveChannel(archived)
        release.continuation.finish()
        await members.value
        #expect(workspace.conversation(for: restored).canPost)
    }

    @Test("起動時に非公開アーカイブの参加状態を復元する")
    func coldStartPrivateArchive() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        var archive = channel
        archive.is_private = true
        archive.archive_at = "2026-11-20T00:00:00Z"
        let channelList = try JSONEncoder().encode([archive])
        harness.stub { request in
            switch request.url?.path {
            case "/api/channels": return (200, [:], channelList)
            case "/api/channel-read-states": return (200, [:], Data("[]".utf8))
            case "/api/shapes/users":
                return (200, ["electric-handle": "users", "electric-offset": "1_0"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            default: throw ZooError.invalidResponse
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        #expect(workspace.joinedChannelIDs.contains(archive.id))
    }

    @Test("退出成功時だけ会話・ナビゲーション・下書きの参照を解除する", arguments: ["failed", "public", "restricted"])
    func leave(result: String) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        var original = channel; original.created_user_id = peer.id
        let channel = original
        let fails = result == "failed"
        harness.stub { request in
            if request.httpMethod == "GET" {
                #expect(!fails)
                switch request.url?.path {
                case "/api/channels": return (200, [:], try JSONEncoder().encode(result == "restricted" ? [] : [channel]))
                case "/api/channel-read-states": return (200, [:], Data("[]".utf8))
                case "/api/shapes/users":
                    return (200, ["electric-handle": "users", "electric-offset": "1_0"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
                default: throw ZooError.invalidResponse
                }
            }
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/channels/\(channel.id)/leave")
            return fails ? (500, [:], Data()) : (200, [:], Data(#"{"data":{}}"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let conversation = workspace.conversation(for: channel)
        conversation.drafts["root"] = "下書き"
        do { try await workspace.leaveChannel(channel); #expect(!fails) }
        catch { #expect(fails) }
        #expect(workspace.joinedChannelIDs.contains(channel.id) == fails)
        #expect(workspace.channelPath.isEmpty == !fails)
        #expect(conversation.active == fails)
        #expect(workspace.channels.contains(where: { $0.id == channel.id }) == (result != "restricted"))
        if fails { #expect(conversation.drafts["root"] == "下書き") }
    }

    @Test("退出前の一覧が取得中なら、完了後に新しい一覧で参加状態を更新する", .timeLimit(.minutes(1)))
    func leavesDuringRefresh() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        var original = channel
        original.created_user_id = peer.id
        let channel = original
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        let refreshed = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish(); refreshed.continuation.finish() }
        let requests = Mutex(0)
        harness.stub { request in
            switch request.url?.path {
            case "/api/channels/\(channel.id)/leave": return (200, [:], Data())
            case "/api/channels":
                if requests.withLock({ $0 += 1; return $0 }) == 1 {
                    started.continuation.yield(())
                    var iterator = release.stream.makeAsyncIterator()
                    _ = await iterator.next()
                }
                return (200, [:], try JSONEncoder().encode([channel]))
            case "/api/channel-read-states": return (200, [:], Data("[]".utf8))
            case "/api/shapes/users":
                return (200, ["electric-handle": "users", "electric-offset": "1_0"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            default: throw ZooError.invalidResponse
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let first = Task { defer { started.continuation.finish() }; await workspace.refresh() }
        var beginning = started.stream.makeAsyncIterator()
        try #require(await beginning.next() != nil)
        try await workspace.leaveChannel(channel)
        #expect(workspace.channels.isEmpty && workspace.joinedChannelIDs.isEmpty)
        withObservationTracking { _ = workspace.hasLoaded } onChange: { refreshed.continuation.yield(()) }
        release.continuation.finish()
        await first.value
        var completion = refreshed.stream.makeAsyncIterator()
        _ = await completion.next()
        #expect(requests.withLock { $0 } == 2)
        #expect(workspace.channels.map(\.id) == [channel.id] && workspace.joinedChannelIDs.isEmpty)
    }

    @Test("追加・削除を即時反映し、次回取得では別端末の変更を受け入れる")
    func memberWrites() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, me = me, peer = peer, target = target
        let requests = Mutex<[String]>([])
        harness.stub { request in
            let path = request.url!.path
            requests.withLock { $0.append("\(request.httpMethod!) \(path)") }
            if path == "/api/channels" { return (200, [:], try JSONEncoder().encode([channel])) }
            if path == "/api/channel-read-states" {
                return (200, [:], try JSONEncoder().encode([ChannelReadState(channel_id: channel.id, has_unread: false, last_read_at: nil)]))
            }
            if path == "/api/shapes/users" {
                let rows = try [me, peer, target].map { person -> JSONValue in
                    .object(["key": .string(person.id), "headers": .object(["operation": .string("insert")]),
                             "value": try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(person))])
                } + [.object(["headers": .object(["control": .string("up-to-date")])])]
                return (200, ["electric-handle": "people", "electric-offset": "0_1"], try JSONEncoder().encode(rows))
            }
            if path == "/api/shapes/channel_users" {
                let rows: [JSONValue] = [me, peer].map { person in
                    .object(["key": .string(person.id), "headers": .object(["operation": .string("insert")]),
                             "value": .object(["channel_id": .string(channel.id), "user_id": .string(person.id)])])
                } + [.object(["headers": .object(["control": .string("up-to-date")])])]
                return (200, ["electric-handle": "members", "electric-offset": "0_1"], try JSONEncoder().encode(rows))
            }
            if request.httpMethod == "POST" {
                #expect(path == "/api/channels/\(channel.id)/users")
                #expect(try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request)) == ["user_id": .string(target.id)])
            } else { #expect(path == "/api/channels/\(channel.id)/users/\(peer.id)" && request.httpMethod == "DELETE") }
            return (200, [:], Data(#"{"data":{}}"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        await workspace.loadMembers(channelID: channel.id)
        try #require(workspace.channelMembers[channel.id]?.count == 2)
        try await workspace.changeChannelMember(channel, person: target, adding: true)
        #expect(Set(workspace.channelMembers[channel.id]!.map(\.id)) == [me.id, peer.id, target.id])
        try await workspace.changeChannelMember(channel, person: peer, adding: false)
        #expect(Set(workspace.channelMembers[channel.id]!.map(\.id)) == [me.id, target.id])
        #expect(requests.withLock { $0.filter { $0 == "GET /api/shapes/channel_users" }.count } == 1)
        await workspace.loadMembers(channelID: channel.id)
        #expect(Set(workspace.channelMembers[channel.id]!.map(\.id)) == [me.id, peer.id])
        #expect(workspace.updatingChannels.isEmpty)
    }

    @Test("変更前に始まった遅いメンバー一覧は、成功した追加を取り消さない")
    func lateMemberRead() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counter = Mutex(0)
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { request in
            if request.httpMethod == "POST" { return (200, [:], Data(#"{"data":{}}"#.utf8)) }
            let index = counter.withLock { $0 += 1; return $0 }
            if index == 2 {
                started.continuation.yield(())
                for await _ in release.stream { break }
            }
            return (200, ["electric-handle": "members", "electric-offset": "0_1"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        await workspace.loadMembers(channelID: channel.id)
        let conversation = workspace.conversation(for: channel)
        #expect(conversation.userIDForName(target.user_name) == nil)
        let pending = Task { defer { started.continuation.finish() }; await workspace.loadMembers(channelID: channel.id) }
        defer { pending.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        try await workspace.changeChannelMember(channel, person: target, adding: true)
        release.continuation.finish()
        await pending.value
        #expect(workspace.channelMembers[channel.id]?.map(\.id) == [target.id])
        #expect(workspace.people[target.id] == nil)
        let mentions = EncryptedMentions.extract(from: "@@\(target.user_name)", userIDForName: conversation.userIDForName)
        #expect(mentions.userIds == [target.id] && mentions.warmUserIds == [target.id])
        await workspace.loadMembers(channelID: channel.id)
        #expect(conversation.userIDForName(target.user_name) == nil)
        #expect(workspace.channelMembers[channel.id]?.isEmpty == true)
    }

    @Test("メンバー変更失敗では一覧を保ち、再試行成功で古い取得エラーを消す")
    func retriesMemberWrite() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let fails = Mutex(false)
        harness.stub { request in
            if fails.withLock({ $0 }) { return (503, [:], Data()) }
            if request.httpMethod == "POST" { return (200, [:], Data(#"{"data":{}}"#.utf8)) }
            return (200, ["electric-handle": "members", "electric-offset": "0_1"], Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        await workspace.loadMembers(channelID: channel.id)
        fails.withLock { $0 = true }
        await workspace.loadMembers(channelID: channel.id)
        try #require(workspace.memberErrors[channel.id] != nil)
        do {
            try await workspace.changeChannelMember(channel, person: target, adding: true)
            Issue.record("通信失敗を通知する必要があります。")
        } catch { #expect(workspace.channelMembers[channel.id]?.isEmpty == true) }
        #expect(workspace.updatingChannels.isEmpty)
        fails.withLock { $0 = false }
        try await workspace.changeChannelMember(channel, person: target, adding: true)
        #expect(workspace.channelMembers[channel.id]?.map(\.id) == [target.id])
        #expect(workspace.memberErrors[channel.id] == nil)
    }
}
