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

    @Test("ローカルの投稿への返信はローカルのまま送り、新しい投稿の既定値にはしない")
    func localReplyKeepsLocal() throws {
        #expect(HomeVisibility.forReply(.unlisted, parent: "local", channelLinked: false) == .local)
        #expect(HomeVisibility.forReply(.public, parent: "local", channelLinked: true) == .local)
        #expect(HomeVisibility.forReply(.public, parent: "unlisted", channelLinked: false) == .unlisted)
        #expect(!HomeVisibility.selectable.contains(.local))
        let suite = "home-local-reply-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(["visibility": "local", "apub": false], forKey: HomeComposeDefaults.key(server: "s", userID: "u"))
        #expect(HomeComposeDefaults.load(server: "s", userID: "u", defaults: defaults).0 == .unlisted)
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

    @Test("ユーザー検索は、連合先の指定（@user@host・URL）だけを確定まで送らない", arguments: [
        ("sakura", false), ("@sakura", false), ("@hana@example.social", true), ("hana@example.social", true),
        ("https://example.social/users/hana", true), ("  @hana@ex  ", true), ("HTTPS://example.social/users/hana", true),
    ])
    func remoteSearchWaitsForSubmit(query: String, remote: Bool) {
        #expect(HomeUserSearchView.isRemote(query) == remote)
    }

    @Test("ユーザー検索は、URL のスキームだけを小文字にして送る")
    func normalizesSearchScheme() {
        #expect(HomeUserSearchView.normalized(" Https://Example.social/@Hana ") == "https://Example.social/@Hana")
        #expect(HomeUserSearchView.normalized("Sakura") == "Sakura")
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

    @Test("書き込みのあとの状態を受け取っていない行が表示範囲へ戻ったら、確認済みの範囲でも確かめ直す")
    func unconfirmedRowReturningToViewportIsChecked() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let checks = Mutex(0)
        harness.stub { request in
            if request.url?.path == "/api/home/entries" {
                checks.withLock { $0 += 1 }
                return (200, [:], try Self.json([Self.row(0)]))
            }
            return (200, [:], try Self.json([Self.row(0)]))
        }
        let shared = HomePendingPosts()
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil,
                              gateInterval: .milliseconds(10), sharedPending: shared)
        defer { store.shutdown() }
        let running = Task { await store.run() }
        defer { running.cancel() }
        try await eventually { store.posts.count == 1 && !store.refreshing }
        let row = store.posts[0]

        // 確認済みの行へ戻るだけなら確かめない。
        store.viewport([], atTop: false)
        store.viewport(["p0"], atTop: false)
        try await Task.sleep(for: .milliseconds(100))
        #expect(checks.withLock { $0 } == 0)

        // 書き込んだあと（取り直しが始めた時点の表示範囲に入っていなかった）、表示範囲へ戻ったら確かめる。
        store.viewport([], atTop: false)
        shared.markWritten("p0")
        #expect(store.isUnconfirmed(row))
        store.viewport(["p0"], atTop: false)
        try await eventually { checks.withLock { $0 } == 1 && !store.refreshing }
        #expect(!store.isUnconfirmed(row))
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

    @Test("投稿を消すと、消す前に送った取得の応答が届いても戻らず、返信先の表示からも外れる")
    func deletedPostDoesNotReturnFromStaleResponse() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let deleted = Mutex([String]())
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { request in
            if request.httpMethod == "DELETE" {
                deleted.withLock { $0.append(request.url?.path ?? "") }
                return (200, [:], Data("{}".utf8))
            }
            let count = heads.withLock { value in
                value += 1
                return value
            }
            // 2 回目の取得は、削除が終わるまで応答を止める。
            if count == 2 { for await _ in gate { break } }
            let reply = Self.row(0, extra: ["parent_id": "p1",
                                            "parent": ["id": "p1", "user_name": "user1", "content": "投稿1"]])
            return (200, [:], try Self.json([reply, Self.row(1)]))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.reload()
        #expect(store.posts.map(\.id) == ["p0", "p1"])

        let stale = Task { await store.refresh(retain: true, includeHead: true) }
        try await eventually { heads.withLock { $0 } == 2 }
        #expect(await store.delete(store.posts[1]))
        release.yield()
        release.finish()
        await stale.value

        #expect(deleted.withLock { $0 } == ["/api/home/p1"])
        #expect(store.posts.map(\.id) == ["p0"])
        #expect(store.posts.first?.parent == nil)
        #expect(store.posts.first?.parent_id == "p1")
    }

    @Test("取得中にリノートしたら、その取得を待ってから先頭を取り直し、届くまで同じ投稿を操作させない")
    func writeWaitsForInFlightRefresh() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let reposts = Mutex(0)
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { request in
            if request.url?.path == "/api/activitypub/reposts" {
                reposts.withLock { $0 += 1 }
                return (200, [:], Data("{}".utf8))
            }
            let count = heads.withLock { value in
                value += 1
                return value
            }
            // 2 回目の取得は、リノートを送るまで応答を止める。
            if count == 2 { for await _ in gate { break } }
            return (200, [:], try Self.json([Self.row(0, extra: ["reposted": count >= 3])]))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.reload()
        #expect(store.posts.first?.reposted == false)

        let inFlight = Task { await store.refresh(retain: true, includeHead: true) }
        try await eventually { heads.withLock { $0 } == 2 }
        let write = Task { await store.toggleRepost(store.posts[0]) }
        try await eventually { reposts.withLock { $0 } == 1 }
        #expect(store.pendingPostID == "p0")
        release.yield()
        release.finish()
        await inFlight.value
        await write.value

        #expect(heads.withLock { $0 } == 3)
        #expect(store.posts.first?.reposted == true)
        #expect(store.pendingPostID == nil)
    }

    @Test("同じ投稿への書き込みは画面をまたいで重ねず、各画面は新しい状態を受け取るまで操作させない")
    func writesAreSharedAndConfirmed() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let reposts = Mutex(0)
        let failHeads = Mutex(false)
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { request in
            if request.url?.path == "/api/activitypub/reposts" {
                reposts.withLock { $0 += 1 }
                for await _ in gate { break }
                return (200, [:], Data("{}".utf8))
            }
            if failHeads.withLock({ $0 }) { return (500, [:], Data("{}".utf8)) }
            return (200, [:], try Self.json([Self.row(0)]))
        }
        let shared = HomePendingPosts()
        let timeline = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil,
                                 sharedPending: shared)
        let thread = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil,
                               feed: .thread("p0"), sharedPending: shared)
        defer {
            timeline.shutdown()
            thread.shutdown()
        }
        await timeline.reload()
        let row = timeline.posts[0]

        failHeads.withLock { $0 = true }
        let write = Task { await timeline.toggleRepost(timeline.posts[0]) }
        try await eventually { reposts.withLock { $0 } == 1 }
        // 別の画面の同じ投稿は、書き込み中は操作できず、送らない。
        #expect(thread.isBusy(row))
        await thread.toggleRepost(timeline.posts[0])
        #expect(reposts.withLock { $0 } == 1)
        release.yield()
        release.finish()
        await write.value

        // 取り直しに失敗したので、確かめられるまで操作させない。
        #expect(!shared.ids.contains("p0"))
        // 別の画面でも、新しい状態を受け取るまで同じ投稿を操作させない。
        #expect(timeline.isUnconfirmed(row) && timeline.isBusy(row) && thread.isBusy(row))
        await thread.toggleRepost(timeline.posts[0])
        #expect(reposts.withLock { $0 } == 1)
        failHeads.withLock { $0 = false }
        #expect(await timeline.refreshAfterWrite())
        #expect(!timeline.isBusy(row))
        // 別の画面は、自分で新しい状態を受け取るまで操作させない。
        #expect(thread.isBusy(row))
        await thread.reload()
        #expect(!thread.isBusy(row))
    }

    @Test("投稿者の見出しは、取得中の要求を 1 回にまとめ、見えない間は取らず、中断・失敗した分は戻ったときに取り直す")
    func profileHeaderLoadsOnlyWhileVisible() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let accounts = Mutex(0)
        let follows = Mutex(0)
        let failNext = Mutex(true)
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { request in
            switch request.url?.path {
            case "/api/activitypub/accounts":
                let count = accounts.withLock { value in
                    value += 1
                    return value
                }
                // 1 回目は失敗、2 回目は応答を止める。
                if failNext.withLock({ value in defer { value = false }; return value }) { return (500, [:], Data("{}".utf8)) }
                if count == 2 { for await _ in gate { break } }
                return (200, [:], Data(#"{"id":"u1","user_name":"hana","remote":true,"following":true}"#.utf8))
            case "/api/activitypub/follows":
                follows.withLock { $0 += 1 }
                return (200, [:], Data("{}".utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "me", user_name: "you", display_name: "あなた"),
                                       recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let model = HomeProfileModel(actor: "u1", workspace: workspace)

        // 初回の失敗のあと、間隔を待たずに戻ったときに取り直す。
        await model.resumed()
        #expect(model.failed && model.account == nil)
        model.stop()
        let resumed = Task { await model.resumed() }
        try await eventually { accounts.withLock { $0 } == 2 }
        // 取得中に頼まれた分は、終わってから 1 回にまとめる。
        let first = Task { await model.load() }
        let second = Task { await model.load() }
        // 2 つの要求が、止めた応答より先に届くようにする。
        for _ in 0..<5 { await Task.yield() }
        release.yield()
        release.finish()
        await resumed.value
        await first.value
        await second.value
        #expect(accounts.withLock { $0 } == 3)
        #expect(model.account?.following == true && !model.failed)

        // 見えない間にフォローが終わったら取り直さず、戻ったときに間隔を待たずに取る。
        model.stop()
        #expect(await model.follow(remove: true))
        #expect(follows.withLock { $0 } == 1)
        #expect(accounts.withLock { $0 } == 3)
        await model.resumed()
        #expect(accounts.withLock { $0 } == 4)
        // 取り直したばかりなら、戻っても取らない。
        model.stop()
        await model.resumed()
        #expect(accounts.withLock { $0 } == 4)
    }

    @Test("連合の状態は、取れたら控えて取り直さず、失敗したら次に頼まれたときに取り直す")
    func federationStatusCachesOnlySuccess() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex(0)
        harness.stub { request in
            guard request.url?.path == "/api/activitypub/status" else { return (200, [:], Data("{}".utf8)) }
            let count = requests.withLock { value in
                value += 1
                return value
            }
            if count == 1 { return (500, [:], Data("{}".utf8)) }
            return (200, [:], Data(#"{"enabled":true}"#.utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "me", user_name: "you", display_name: "あなた"),
                                       recentEmojiDefaults: nil)
        defer { workspace.shutdown() }

        #expect(await workspace.homeFederationEnabled() == nil)
        #expect(await workspace.homeFederationEnabled() == true)
        #expect(await workspace.homeFederationEnabled() == true)
        #expect(requests.withLock { $0 } == 2)
    }

    @Test("書き込みより前に始めた取得の応答では未確認の印を外さず、印がある間は消す操作も送らない")
    func staleResponseDoesNotConfirmWrite() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let deletes = Mutex(0)
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { request in
            if request.url?.path == "/api/activitypub/reposts" { return (200, [:], Data("{}".utf8)) }
            if request.httpMethod == "DELETE" {
                deletes.withLock { $0 += 1 }
                return (200, [:], Data("{}".utf8))
            }
            let count = heads.withLock { value in
                value += 1
                return value
            }
            // 2 回目（書き込みより前に始めた取得）は書き込みのあとに古い状態を返し、3 回目以降は失敗する。
            if count == 2 { for await _ in gate { break } }
            if count >= 3 { return (500, [:], Data("{}".utf8)) }
            return (200, [:], try Self.json([Self.row(0, extra: ["reposted": false])]))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.reload()

        let inFlight = Task { await store.refresh(retain: true, includeHead: true) }
        try await eventually { heads.withLock { $0 } == 2 }
        let write = Task { await store.toggleRepost(store.posts[0]) }
        // 書き込みが通って印が付いてから、古い応答を返す。
        try await eventually { store.isUnconfirmed(store.posts[0]) }
        release.yield()
        release.finish()
        await inFlight.value
        await write.value

        #expect(heads.withLock { $0 } == 3)
        #expect(store.isUnconfirmed(store.posts[0]))
        #expect(!(await store.delete(store.posts[0])))
        #expect(deletes.withLock { $0 } == 0)
    }

    @Test("別の画面で消した投稿は、まだ一覧になくても、取得中の応答から出てこない")
    func remoteDeletionCancelsInFlightFetch() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let heads = Mutex(0)
        let (gate, release) = AsyncStream<Void>.makeStream()
        harness.stub { _ in
            let count = heads.withLock { value in
                value += 1
                return value
            }
            if count == 1 { return (200, [:], try Self.json([Self.row(1)])) }
            // 2 回目の取得は、消した投稿を含んだまま、削除の通知のあとに返る。
            for await _ in gate { break }
            return (200, [:], try Self.json([Self.row(0), Self.row(1)]))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.reload()
        #expect(store.posts.map(\.id) == ["p1"])

        let stale = Task { await store.refresh(retain: true, includeHead: true) }
        try await eventually { heads.withLock { $0 } == 2 }
        store.removeLocally(postID: "p0")
        release.yield()
        release.finish()
        await stale.value
        #expect(store.posts.map(\.id) == ["p1"])
    }

    @Test("消した投稿は、引用と返信先の引用からも外す")
    func deletionClearsQuotesAndParentQuote() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in
            let quote: [String: Any] = ["uri": "https://example.invalid/q", "post": ["id": "p9"]]
            return (200, [:], try Self.json([
                Self.row(1, extra: ["quote": quote]),
                Self.row(2, extra: ["parent": ["id": "p3", "content": "返信先", "quote": quote]]),
            ]))
        }
        let store = HomeStore(client: harness.client, userID: "me", server: harness.api.settings.server, defaults: nil)
        defer { store.shutdown() }
        await store.reload()
        #expect(store.posts.first?.quote?.post?.id == "p9")
        #expect(store.posts.last?.parent?.quote?.post?.id == "p9")

        store.removeLocally(postID: "p9")
        #expect(store.posts.map(\.id) == ["p1", "p2"])
        #expect(store.posts.first?.quote?.post == nil)
        #expect(store.posts.last?.parent?.quote?.post == nil)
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
