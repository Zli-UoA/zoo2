import Foundation
import Synchronization
import Testing
@testable import Zoo

@MainActor
@Suite("テーマトピック（チャンネルのカテゴリ）")
struct ThemeTopicsTests {
    private func channel(_ name: String) -> Channel {
        Channel(id: name, channel_name: name, is_private: false, is_dm: false)
    }

    @Test("最も長く一致する接頭辞のフォルダへ、一覧の並びを保って振り分ける")
    func groupsByLongestPrefix() {
        let channels = ["一般", "dev_ios", "dev_infra_k8s", "dev_android", "dev", "dev_infra_db"].map(channel)
        let topics = [ThemeTopic(prefix: "dev_", name: "開発部"), ThemeTopic(prefix: "dev_infra_", name: "基盤")]
        let entries = themeTopicFolders(channels, topics: topics)
        #expect(entries == [
            .channel(channel("一般")),
            .folder(topics[0], [channel("dev_ios"), channel("dev_android")]),
            .folder(topics[1], [channel("dev_infra_k8s"), channel("dev_infra_db")]),
            .channel(channel("dev")),
        ])
    }

    @Test("フォルダの開閉は接続先とユーザーごとに保存する")
    func storesFolderStatePerAccount() throws {
        let suite = "theme-topic-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let state = ThemeTopicFolderState(server: "https://zoo.example/", userID: "USER", defaults: defaults)
        #expect(state.isOpen("dev_"))
        state.setOpen("dev_", false)
        #expect(!state.isOpen("dev_"))
        #expect(!ThemeTopicFolderState(server: "https://zoo.example", userID: "user", defaults: defaults).isOpen("dev_"))
        #expect(ThemeTopicFolderState(server: "https://other.example", userID: "user", defaults: defaults).isOpen("dev_"))
        #expect(ThemeTopicFolderState(server: "https://zoo.example", userID: "other", defaults: defaults).isOpen("dev_"))
        state.setOpen("dev_", true)
        #expect(ThemeTopicFolderState(server: "https://zoo.example", userID: "user", defaults: defaults).isOpen("dev_"))
    }

    @Test("呼び出し元が取り消されても取得結果を反映し、取得中の要求は完了後の 1 回の再取得にまとめる",
          .timeLimit(.minutes(1)))
    func coalescesReloadsWhileFetching() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let arrived = AsyncStream<Int>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let entered = AsyncStream<Void>.makeStream()
        defer { arrived.continuation.finish(); release.continuation.finish(); entered.continuation.finish() }
        let requests = Mutex(0)
        let releases = release.stream
        harness.stub { request in
            #expect(request.url?.path == "/api/workspace/theme-topics")
            let count = requests.withLock { $0 += 1; return $0 }
            arrived.continuation.yield(count)
            // 応答はテストが 1 件ずつ返す（遅い応答）。
            var waiting = releases.makeAsyncIterator()
            _ = await waiting.next()
            return (200, [:], Data(#"{"topics":[{"prefix":"dev_","name":"版\#(count)"},{"prefix":"","name":"空"}]}"#.utf8))
        }
        let me = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")
        let workspace = WorkspaceStore(client: harness.client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        var requested = arrived.stream.makeAsyncIterator()
        var joined = entered.stream.makeAsyncIterator()

        // 前面復帰の処理（`.task(id: scenePhase)`）が取得中に取り消されても、届いた一覧を使う。
        let resumed = Task { await workspace.loadThemeTopics() }
        #expect(await requested.next() == 1)
        resumed.cancel()
        release.continuation.yield(())
        await resumed.value
        #expect(workspace.themeTopics == [ThemeTopic(prefix: "dev_", name: "版1")])

        // 取得中に重なった 2 件の要求は、完了後の 1 回の取得にまとめる。
        // テストも取得も MainActor で動くため、`entered` を送ってから合流までに中断点は無い。
        let first = Task { await workspace.loadThemeTopics() }
        #expect(await requested.next() == 2)
        let overlapping = (0..<2).map { _ in
            Task {
                entered.continuation.yield(())
                await workspace.loadThemeTopics()
            }
        }
        for _ in overlapping { _ = await joined.next() }
        release.continuation.yield(())
        #expect(await requested.next() == 3)
        release.continuation.yield(())
        await first.value
        for task in overlapping { await task.value }
        #expect(requests.withLock { $0 } == 3)
        #expect(workspace.themeTopics == [ThemeTopic(prefix: "dev_", name: "版3")])

        // サインアウト・アカウント切替（`shutdown()`）のあとに届いた応答は使わず、取り直さない。
        let stopped = Task { await workspace.loadThemeTopics() }
        #expect(await requested.next() == 4)
        let waiting = Task {
            entered.continuation.yield(())
            await workspace.loadThemeTopics()
        }
        _ = await joined.next()
        workspace.shutdown()
        release.continuation.yield(())
        await stopped.value
        await waiting.value
        await workspace.loadThemeTopics()
        #expect(workspace.themeTopics.isEmpty)
        #expect(requests.withLock { $0 } == 4)
    }

    @Test("ほかの控えがなくても保存済みのテーマトピックを使い、取得済みの結果は控えで上書きしない",
          .timeLimit(.minutes(1)))
    func restoresCachedTopicsWithoutWorkspaceCache() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let me = Person(id: "33333333-3333-4333-8333-333333333333", user_name: "you", display_name: "あなた")
        let cache = try await SyncCache.open(inMemory: true)
        let sync = SyncSession(cache: cache, lease: try await cache.activate(connection: SyncCache.connectionKey(harness.api.settings), user: me))
        _ = try await sync.storeRecovery(ThemeTopicRegistry(topics: [ThemeTopic(prefix: "dev_", name: "控え")]),
                                         key: "rest:api/workspace/theme-topics")
        let client = NativeChatClient(api: harness.api, sync: sync)
        let empty = Mutex(false)
        harness.stub { request in
            #expect(request.url?.path == "/api/workspace/theme-topics")
            if empty.withLock({ $0 }) { return (200, [:], Data(#"{"topics":[]}"#.utf8)) }
            return (200, [:], Data(#"{"topics":[{"prefix":"dev_","name":"最新"}]}"#.utf8))
        }
        // 共有ユーザーの控えがないため、一覧全体の復元（`cachedWorkspace()`）はできない。
        let restored = try await client.cachedWorkspace()
        #expect(restored == nil)

        let workspace = WorkspaceStore(client: client, user: me, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.restoreCachedThemeTopics()
        #expect(workspace.themeTopics == [ThemeTopic(prefix: "dev_", name: "控え")])

        await workspace.loadThemeTopics()
        #expect(workspace.themeTopics == [ThemeTopic(prefix: "dev_", name: "最新")])
        try await sync.storeRecovery(ThemeTopicRegistry(topics: [ThemeTopic(prefix: "dev_", name: "古い")]),
                                     key: "rest:api/workspace/theme-topics")
        await workspace.restoreCachedThemeTopics()
        #expect(workspace.themeTopics == [ThemeTopic(prefix: "dev_", name: "最新")])

        // サーバーで全件削除された（空の一覧）後も、控えでフォルダを戻さない。
        empty.withLock { $0 = true }
        await workspace.loadThemeTopics()
        #expect(workspace.themeTopics.isEmpty)
        try await sync.storeRecovery(ThemeTopicRegistry(topics: [ThemeTopic(prefix: "dev_", name: "古い")]),
                                     key: "rest:api/workspace/theme-topics")
        await workspace.restoreCachedThemeTopics()
        #expect(workspace.themeTopics.isEmpty)
    }
}
