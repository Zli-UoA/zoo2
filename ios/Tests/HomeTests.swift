import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("ホームのタイムライン", .timeLimit(.minutes(1)))
struct HomeTests {
    nonisolated private static func row(_ index: Int, entry: String? = nil, extra: [String: Any] = [:]) -> [String: Any] {
        var value: [String: Any] = ["id": "p\(index)", "user_id": "u\(index)", "user_name": "user\(index)",
                                    "display_name": "利用者\(index)", "content": "投稿\(index)",
                                    "created_at": "2026-12-01T00:00:00Z"]
        if let entry { value["entry_id"] = entry }
        return value.merging(extra) { _, new in new }
    }

    nonisolated private static func json(_ rows: [[String: Any]]) throws -> Data { try JSONSerialization.data(withJSONObject: rows) }

    private func eventually(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(condition())
    }

    @Test("外部投稿の別サーバーのリアクションは登録画像の ID とホスト付きの名前で表示する")
    func remoteReactionGlyph() throws {
        let id = String(repeating: "a", count: 64)
        let code = ":cat@other.example:"
        let emoji = ["name": code, "url": "https://cdn.example/cat.png", "image_id": id]
        let row = Self.row(1, extra: [
            "id": "https://peer.example/notes/abc", "remote": true,
            "reactions": [["reaction": code, "emoji": emoji, "count": 2]],
        ])
        let posts = try JSONDecoder().decode([HomePost].self, from: Self.json([row]))
        #expect(posts.first?.reactions?.first?.glyph == "apub:\(id)::cat@other.example:")
    }

    @Test("リアクション・画像・引用・返信先の既定値を持つ項目が欠けても、その欄を捨てずに表示する")
    func decodesMissingOptionalFields() throws {
        let row: [String: Any] = [
            "id": "p1", "user_id": "u1", "user_name": "sakura", "display_name": "さくら", "content": "本文",
            "created_at": "2026-01-01T00:00:00Z", "entry_id": "p1",
            "reactions": [["reaction": "👍"]],
            "media": [["url": "https://example.invalid/a.png", "media_type": NSNull()]],
            "quote": ["uri": "https://example.invalid/q", "post": ["id": "q1"]],
            "parent": ["id": "p0", "content": NSNull()],
        ]
        let post = try JSONDecoder().decode(HomePost.self, from: JSONSerialization.data(withJSONObject: row))
        #expect(post.reactions?.first?.count == 0)
        #expect(post.reactions?.first?.selected == false)
        #expect(post.media?.first?.media_type == "")
        #expect(post.quote?.post?.id == "q1")
        #expect(post.parent?.content == "")
    }

    @Test("過去の 50 件を末尾に近づいたら先読みし、失敗したら再試行の操作まで自動では取らない")
    func pagesOlderPostsAndStopsAfterFailure() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex([String]())
        let failOlder = Mutex(false)
        harness.stub { request in
            let components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)
            let before = components?.queryItems?.first { $0.name == "before" }?.value
            requests.withLock { $0.append(before ?? "head") }
            #expect(request.url?.path == "/api/home")
            #expect(components?.queryItems?.first { $0.name == "timeline" }?.value == "home")
            guard let before else {
                // 形の違う項目（reactions）があっても行は残し、同じ投稿のリポストは別の行として扱う。
                var rows = (0..<49).map { Self.row($0) }
                rows[1]["reactions"] = "壊れた値"
                rows.append(Self.row(0, entry: "repost:p0:u9"))
                return (200, [:], try Self.json(rows))
            }
            if failOlder.withLock({ $0 }) { return (500, [:], Data("{}".utf8)) }
            let start = before == "repost:p0:u9" ? 100 : 150
            return (200, [:], try Self.json((start..<(start + 50)).map { Self.row($0) }))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        // 自動の先読みは、画面が見えている（run の）間だけ。
        let running = Task { await store.run() }
        defer { running.cancel() }
        try await eventually { store.posts.count == 50 && !store.refreshing }
        #expect(store.posts[1].content == "投稿1")
        #expect(store.posts[1].reactions == nil)
        #expect(store.posts.last?.entryID == "repost:p0:u9")
        #expect(store.hasMore)

        // 末尾から 11 件目では取らず、10 件目に入ったら取る。
        store.rowAppeared(store.posts[39])
        #expect(!store.loadingOlder)
        store.rowAppeared(store.posts[40])
        try await eventually { !store.loadingOlder && store.posts.count == 100 }
        #expect(requests.withLock { $0 } == ["head", "repost:p0:u9"])

        failOlder.withLock { $0 = true }
        store.rowAppeared(store.posts[95])
        try await eventually { store.olderError && !store.loadingOlder }
        store.rowAppeared(store.posts[99])
        #expect(!store.loadingOlder)
        #expect(requests.withLock { $0.count } == 3)

        failOlder.withLock { $0 = false }
        store.loadOlder()
        try await eventually { !store.loadingOlder && store.posts.count == 150 }
        #expect(!store.olderError)
    }

    @Test("表示範囲だけの再確認は先頭を取り直さず、確認した範囲で返らなかった投稿を外す")
    func checksVisibleEntriesWithoutHead() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let checkedBodies = Mutex([[String: JSONValue]]())
        harness.stub { request in
            switch request.url?.path {
            case "/api/home/entries":
                let body = try JSONDecoder().decode([String: JSONValue].self, from: StubProtocol.body(request))
                checkedBodies.withLock { $0.append(body) }
                var kept = Self.row(120)
                kept["content"] = "編集後"
                return (200, [:], try Self.json([kept]))
            default:
                let before = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
                    .queryItems?.first { $0.name == "before" }?.value
                if before == nil {
                    heads.withLock { $0 += 1 }
                    return (200, [:], try Self.json((0..<50).map { Self.row($0) }))
                }
                return (200, [:], try Self.json((100..<150).map { Self.row($0) }))
            }
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.select(.local)
        store.loadOlder()
        try await eventually { store.posts.count == 100 && !store.loadingOlder }
        store.viewport(["p120", "p121"], atTop: false)
        await store.refresh(retain: true, includeHead: false)

        #expect(heads.withLock { $0 } == 1)
        let body = try #require(checkedBodies.withLock { $0.first })
        #expect(body["entries"] == .array([.string("p120"), .string("p121")]))
        #expect(body["timeline"] == .string("local"))
        #expect(store.posts.first { $0.id == "p120" }?.content == "編集後")
        #expect(!store.posts.contains { $0.id == "p121" })
        #expect(store.posts.count == 99)
    }

    @Test("ライブ通知と表示範囲の移動はゲートの間隔で 1 回の取得にまとめ、非表示で購読と取得を止め、戻ったら取り直す")
    func gatesRefreshesAndStopsWhileHidden() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let checks = Mutex(0)
        harness.stub { request in
            if request.url?.path == "/api/home/entries" {
                checks.withLock { $0 += 1 }
                return (200, [:], try Self.json([]))
            }
            heads.withLock { $0 += 1 }
            return (200, [:], try Self.json((0..<50).map { Self.row($0) }))
        }
        let feed = LiveFeed()
        let hub = HomeLiveHub(interval: .milliseconds(50)) { refresh in
            feed.connections += 1
            let (stream, continuation) = AsyncStream<Void>.makeStream()
            feed.continuation = continuation
            for await _ in stream { await refresh() }
            try Task.checkCancellation()
        }
        defer { hub.close() }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, live: hub,
                              defaults: nil, gateInterval: .seconds(1))
        defer { store.shutdown() }
        var running = Task { await store.run() }
        try await eventually { store.posts.count == 50 && !store.refreshing && hub.isConnected }
        #expect(heads.withLock { $0 } == 1)

        // 間隔の途中に届いた通知と、確認していない行への移動は、間隔が空いたときの 1 回にまとめる。
        feed.continuation?.yield()
        store.viewport(["p0", "unchecked"], atTop: false)
        try await Task.sleep(for: .milliseconds(150))
        feed.continuation?.yield()
        try await Task.sleep(for: .milliseconds(150))
        #expect(heads.withLock { $0 } == 1)
        #expect(checks.withLock { $0 } == 0)
        try await eventually { heads.withLock { $0 } == 2 && !store.refreshing }
        try await Task.sleep(for: .milliseconds(1_200))
        #expect(heads.withLock { $0 } == 2)
        #expect(checks.withLock { $0 } == 1)

        // 見えなくなったら購読を外して接続を切り、予約した取得もしない。
        feed.continuation?.yield()
        running.cancel()
        try await eventually { !hub.isConnected }
        try await Task.sleep(for: .milliseconds(1_200))
        #expect(heads.withLock { $0 } == 2)

        // 戻ったら購読し直し、離れている間の変更を取り直す。
        running = Task { await store.run() }
        defer { running.cancel() }
        try await eventually { heads.withLock { $0 } == 3 && hub.isConnected }
        #expect(feed.connections == 2)
    }

    @Test("通知とホームの購読は /api/home/live の 1 本の接続を共有し、どちらも閉じたら切る")
    func sharesOneLiveConnection() async throws {
        let connections = Mutex(0)
        let deliver = AsyncStream<Void>.makeStream()
        let hub = HomeLiveHub(interval: .milliseconds(300)) { refresh in
            connections.withLock { $0 += 1 }
            for await _ in deliver.stream { await refresh() }
            try Task.checkCancellation()
        }
        defer { hub.close() }
        let inbox = Counter()
        let home = Counter()
        let first = Task { try await hub.observe { inbox.value += 1 } }
        let second = Task { try await hub.observe { home.value += 1 } }
        try await eventually { hub.listenerCount == 2 }
        // 1 秒（ここでは 300 ミリ秒）の間に届いた通知は、購読ごとに 1 回へまとめる。
        deliver.continuation.yield()
        deliver.continuation.yield()
        deliver.continuation.yield()
        try await eventually { inbox.value >= 1 && home.value >= 1 }
        try await Task.sleep(for: .milliseconds(400))
        #expect(inbox.value == 1 && home.value == 1)
        #expect(connections.withLock { $0 } == 1)

        first.cancel()
        try await eventually { hub.listenerCount == 1 }
        #expect(hub.isConnected)
        second.cancel()
        try await eventually { !hub.isConnected }
    }
}

@MainActor
private final class Counter {
    var value = 0
}

@MainActor
private final class LiveFeed {
    var connections = 0
    var continuation: AsyncStream<Void>.Continuation?
}
