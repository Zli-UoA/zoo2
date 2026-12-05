import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("スレッドの手動参加・退出・再開")
struct ThreadDetailsTests {
    private let channel = Channel(id: "11111111-1111-4111-8111-111111111111", channel_name: "一般", is_private: false, is_dm: false)
    private let id = "22222222-2222-4222-8222-222222222222"
    private let user = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")

    nonisolated private static func details(id: String, channelID: String, membership: String, archived: Bool = false, permitted: Bool = true) throws -> Data {
        let row: [String: JSONValue] = ["id": .string(id), "channel_id": .string(channelID), "membership": .string(membership),
            "can_participate": .bool(permitted), "root_deleted": .bool(false),
            "thread_archive_at": archived ? .string("2026-11-20T00:00:00Z") : .null,
            "participant_count": .number(1), "participants": .array([.object([
                "id": .string("44444444-4444-4444-8444-444444444444"), "user_name": .string("sakura"), "display_name": .null, "avatar_url": .null])])]
        return try JSONEncoder().encode(["data": row])
    }

    @Test("参加・退出と再開後の参加を順番に送り、一覧は操作後に一度更新する", arguments: [ThreadAction.join, .leave, .unarchive])
    func mutations(action: ThreadAction) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        let requests = Mutex<[String]>([])
        let membership = Mutex(action == .leave ? "joined" : "none")
        let archived = Mutex(action == .unarchive)
        harness.stub { request in
            let path = request.url!.path
            requests.withLock { $0.append("\(request.httpMethod!) \(path)") }
            if path == "/api/threads" { return (200, [:], Data(#"{"items":[],"next_cursor":null}"#.utf8)) }
            if request.httpMethod == "POST" {
                #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems == [URLQueryItem(name: "participants", value: "none")])
                if path.hasSuffix("/join") { membership.withLock { $0 = "joined" } }
                else if path.hasSuffix("/leave") { membership.withLock { $0 = "left" } }
                else if path.hasSuffix("/unarchive") { archived.withLock { $0 = false } }
                else { Issue.record("想定外の操作です") }
            }
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: membership.withLock { $0 }, archived: archived.withLock { $0 }))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let conversation = workspace.conversation(for: channel)
        conversation.drafts[id] = "返信の下書き"
        let store = ThreadDetailsStore(threadID: id, conversation: conversation, workspace: workspace)
        await store.load()
        #expect(store.details?.participants?.first?.person.name == "sakura")
        await store.change(action)
        #expect(store.error == nil && store.pending == nil)
        #expect(store.details?.membership == (action == .leave ? "left" : "joined"))
        #expect(store.details?.thread_archive_at == nil)
        #expect(conversation.drafts[id] == "返信の下書き")
        let expected = action == .unarchive ? ["unarchive", "join"] : [action.rawValue]
        #expect(requests.withLock { $0.filter { $0.hasPrefix("POST") } } == expected.map { "POST /api/threads/\(id)/\($0)" })
        #expect(requests.withLock { $0.filter { $0 == "GET /api/threads/\(id)" }.count } == 2)
        #expect(requests.withLock { $0.filter { $0 == "GET /api/threads" }.count } == 1)
    }

    @Test("再取得で閲覧拒否・削除が確定したら参加者一覧と操作を閉じる", arguments: [403, 404], [false, true])
    func losesAccess(status: Int, afterWrite: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        let reads = Mutex(0)
        harness.stub { request in
            if request.url?.path == "/api/threads" { return (200, [:], Data(#"{"items":[],"next_cursor":null}"#.utf8)) }
            if request.httpMethod == "GET", reads.withLock({ $0 += 1; return $0 }) > 1 {
                return (status, [:], Data())
            }
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "none"))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let store = ThreadDetailsStore(threadID: id, conversation: workspace.conversation(for: channel), workspace: workspace)
        await store.load()
        try #require(store.details?.participants?.isEmpty == false && store.canParticipate)
        if afterWrite { await store.change(.join) }
        else { await store.load() }
        #expect(store.details == nil && !store.canParticipate && store.error != nil)
    }

    @Test("書き込み拒否時は詳細を再取得し、現在の権限で参加者と操作を表示する", arguments: [403, 404], [false, true])
    func reconcilesRejectedWrite(status: Int, readable: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        let reads = Mutex(0)
        harness.stub { request in
            if request.httpMethod == "POST" { return (status, [:], Data()) }
            #expect(request.url?.path == "/api/threads/\(id)")
            let first = reads.withLock { $0 += 1; return $0 == 1 }
            if !first, !readable { return (status, [:], Data()) }
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "none", permitted: first))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let store = ThreadDetailsStore(threadID: id, conversation: workspace.conversation(for: channel), workspace: workspace)
        await store.load()
        try #require(store.canParticipate)
        await store.change(.join)
        #expect(reads.withLock { $0 } == 2)
        #expect((store.details != nil) == readable)
        #expect(!store.canParticipate && store.error != nil)
    }

    @Test("非参加者の閲覧で参加操作を送らない")
    func readOnly() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        harness.stub { request in
            #expect(request.httpMethod == "GET")
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "none", permitted: false))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel, joined: false)
        let store = ThreadDetailsStore(threadID: id, conversation: workspace.conversation(for: channel), workspace: workspace)
        await store.load()
        #expect(!store.canParticipate)
        await store.change(.join)
        #expect(store.details?.membership == "none")
    }

    @Test("遅い応答を会話失効・画面離脱・ログアウトの後に反映しない", arguments: ["revoke", "stop", "logout"])
    func ignoresLateRead(operation: String) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { _ in
            started.continuation.yield(())
            for await _ in release.stream { break }
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "joined"))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let store = ThreadDetailsStore(threadID: id, conversation: workspace.conversation(for: channel), workspace: workspace)
        let pending = Task { defer { started.continuation.finish() }; await store.load() }
        defer { pending.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        if operation == "revoke" { workspace.revokeChannel(channel.id) }
        else if operation == "logout" { workspace.shutdown() }
        else { store.stop() }
        release.continuation.finish()
        await pending.value
        #expect(store.details == nil && store.error == nil && !store.loading)
    }

    @Test("再開中のログアウト後は参加を送らず、古い参加者を表示しない")
    func logoutDuringReopen() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = channel, id = id
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { request in
            if request.httpMethod == "POST" {
                #expect(request.url?.path == "/api/threads/\(id)/unarchive")
                started.continuation.yield(())
                for await _ in release.stream { break }
                return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "none"))
            }
            return (200, [:], try Self.details(id: id, channelID: channel.id, membership: "none", archived: true))
        }
        let workspace = WorkspaceStore(client: harness.client, user: user, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        workspace.addAndOpen(channel)
        let store = ThreadDetailsStore(threadID: id, conversation: workspace.conversation(for: channel), workspace: workspace)
        await store.load()
        let pending = Task { defer { started.continuation.finish() }; await store.change(.unarchive) }
        defer { pending.cancel() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        workspace.shutdown()
        store.stop()
        release.continuation.finish()
        await pending.value
        #expect(store.details == nil && store.pending == nil && store.error == nil)
    }
}
