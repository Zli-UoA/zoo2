import Foundation
import Synchronization
import Testing
import ZooCore
@testable import Zoo

@MainActor
private final class DelayedSearchClient: GlobalSearchClient {
    let page: SearchPage
    var response: CheckedContinuation<Void, Never>?
    var returned = false
    init(page: SearchPage) { self.page = page }
    func release() { response?.resume(); response = nil }
    func search(q: String, type: GlobalSearchKind, cursor: String?, limit: Int, filters: SearchRequestFilters) async throws -> SearchPage {
        await withCheckedContinuation { response = $0 }
        returned = true
        return page
    }
}

@MainActor
@Suite("全文検索")
struct GlobalSearchTests {
    nonisolated private static let channelID = "11111111-1111-4111-8111-111111111111"
    nonisolated private static let parentID = "22222222-2222-4222-8222-222222222222"
    nonisolated private static let replyID = "33333333-3333-4333-8333-333333333333"
    nonisolated private static let userID = "44444444-4444-4444-8444-444444444444"

    nonisolated private static func messageJSON(_ id: String, parent: String? = nil, author: Bool = true) -> String {
        let parentValue = parent.map { "\"\($0)\"" } ?? "null"
        let authorValue = author ? #""author":{"id":"u","user_name":"bob","display_name":"Bob","avatar_url":null,"is_bot":false},"# : ""
        return #"{"id":"\#(id)","kind":"message","channel_id":"\#(channelID)","channel_name":"general","is_dm":false,"parent_id":\#(parentValue),"user_id":"u",\#(authorValue)"emojis":{"stamp":{"url":"/stamp.png"}},"snippet":"会議の資料","created_at":"2026-11-21T01:02:03.456"}"#
    }

    nonisolated private static let fileJSON = #"{"id":"att-1","kind":"file","message_id":"msg-9","channel_id":"\#(channelID)","channel_name":"general","is_dm":false,"user_id":"u","file_name":"資料.pdf","content_type":"application/pdf","file_size":2048,"width":null,"height":null,"is_sensitive":false,"created_at":"2026-11-21 01:02:03.456"}"#

    nonisolated private static func page(_ items: [String], next: String? = nil, until: String? = "2026-04") -> Data {
        let cursor = next.map { "\"\($0.replacingOccurrences(of: "\"", with: "\\\""))\"" } ?? "null"
        let month = until.map { "\"\($0)\"" } ?? "null"
        return Data(#"{"items":[\#(items.joined(separator: ","))],"next_cursor":\#(cursor),"searched_until":\#(month)}"#.utf8)
    }

    private func store(_ harness: ChatHarness) -> GlobalSearchStore {
        GlobalSearchStore(client: harness.client)
    }

    @Test("会話失効は取得済みの検索結果を消し、ログアウトは検索語も消す")
    func workspaceClearsSearchResults() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in (200, [:], Self.page([Self.messageJSON("m1")])) }
        let workspace = WorkspaceStore(client: harness.client,
            user: Person(id: Self.userID, user_name: "test", display_name: "利用者"), recentEmojiDefaults: nil)
        let search = workspace.search
        search.send(action: .setText("会議"))
        await search.send(action: .submit)?.value
        try #require(search.state.items.count == 1)
        workspace.revokeChannel(Self.channelID)
        #expect(search.state.items.isEmpty)
        workspace.shutdown()
        #expect(search.state.text.isEmpty && search.state.items.isEmpty && search.state.phase == .idle)
        #expect(search.send(action: .submit) == nil)
    }

    @Test("暗号化を観測した会話は検索済みと遅い応答から除外し、会話画面は維持する", arguments: [false, true])
    func encryptionRemovesSearchResults(pending: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let user = Person(id: Self.userID, user_name: "test", display_name: "利用者")
        let cache = try await SyncCache.open(inMemory: true)
        _ = try await cache.activate(connection: SyncCache.connectionKey(harness.api.settings), user: user)
        let channel = Channel(id: Self.channelID, channel_name: "検索対象", is_private: false, is_dm: false)
        var encrypted = channel
        encrypted.encrypted = true
        let channelData = try JSONEncoder().encode(encrypted)
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { request in
            if request.url?.path == "/api/users/me" { return (200, [:], try JSONEncoder().encode(user)) }
            if request.url?.path == "/api/channels/" + Self.channelID { return (200, [:], channelData) }
            #expect(request.url?.path == "/api/search")
            if URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "cursor" }) == true {
                started.continuation.yield(())
                for await _ in release.stream { break }
                return (200, [:], Self.page([Self.messageJSON("late")]))
            }
            return (200, [:], Self.page([Self.messageJSON("first"), Self.fileJSON], next: "older"))
        }
        let app = AppSession(settings: harness.api.settings, transport: harness.api.transport,
            notificationStore: PreviewPushReceiptStore(), previewKeys: InMemoryNotificationPreviewKeys(), syncCache: cache, voipStore: PreviewPushReceiptStore())
        defer { app.logout() }
        await app.resume()
        let workspace = try #require(app.workspace)
        let client = try #require(workspace.client as? NativeChatClient)
        workspace.addAndOpen(channel)
        let conversation = workspace.conversation(for: channel)
        workspace.selectedTab = .search
        let search = workspace.search
        search.send(action: .setText("会議"))
        await search.send(action: .submit)?.value
        try #require(search.state.items.count == 2)
        var request: Task<Void, Never>?
        if pending {
            let older = try #require(search.send(action: .loadOlder))
            request = older
            let completion = Task { await older.value; started.continuation.finish() }
            defer { completion.cancel() }
            var iterator = started.stream.makeAsyncIterator()
            try #require(await iterator.next() != nil)
        }
        defer { request?.cancel() }
        if pending {
            _ = try await client.channel(id: Self.channelID)
        } else {
            let item = try #require(search.state.items.first)
            let opening = try #require(search.send(action: .openResult(rowID: item.rowID)))
            await opening.value
        }
        #expect(workspace.selectedTab == .search)
        #expect(conversation.channel.encrypted == true && !conversation.canPost)
        #expect(workspace.channels.first { $0.id == Self.channelID }?.encrypted == true)
        #expect(search.state.items.isEmpty)
        #expect(workspace.channelPath == [.channel(Self.channelID)])
        #expect(client.sync?.isRevoked(Self.channelID) == false)
        release.continuation.finish()
        await request?.value
        #expect(search.state.items.isEmpty)
        await search.send(action: .submit)?.value
        #expect(search.state.items.isEmpty)
    }

    @Test("検索の期限を超えたら遅い応答で結果を戻さない")
    func searchDeadlineIgnoresLateResponse() async throws {
        let page = try JSONDecoder().decode(SearchPage.self, from: Self.page([Self.messageJSON("late")]))
        let client = DelayedSearchClient(page: page)
        defer { client.release() }
        #expect(GlobalSearchStore.timeout == .seconds(20))
        let search = GlobalSearchStore(client: client, timeout: .milliseconds(20))
        search.send(action: .setText("会議"))
        let request = search.send(action: .submit)
        for _ in 0..<100 where search.state.isSearching { try await Task.sleep(for: .milliseconds(10)) }
        try #require(client.response != nil)
        #expect(search.state.phase == .failed && search.state.error == "検索できませんでした。")
        client.release()
        await request?.value
        #expect(client.returned)
        #expect(search.state.items.isEmpty)
        #expect(search.state.phase == .failed && search.state.error == "検索できませんでした。")
    }

    @Test("検索中の認証切れをワークスペースへ伝えて結果を捨てる")
    func searchReportsExpiredSession() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in (401, [:], Data()) }
        let workspace = WorkspaceStore(client: harness.client,
            user: Person(id: Self.userID, user_name: "test", display_name: "利用者"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        var expired = 0
        workspace.onExpiredSession = { expired += 1 }
        workspace.search.send(action: .setText("会議"))
        await workspace.search.send(action: .submit)?.value
        #expect(expired == 1)
        #expect(workspace.search.state.text.isEmpty && workspace.search.state.items.isEmpty)
    }

    @Test("続きを読んでいる最中の再実行は二重に取得しない")
    func olderDoesNotDoubleFetch() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let count = Mutex(0)
        let gate = AsyncStream<Void>.makeStream()
        harness.stub { _ in
            let n = count.withLock { $0 += 1; return $0 }
            if n == 2 { for await _ in gate.stream { break } }
            return (200, [:], Self.page([Self.messageJSON("m\(n)")], next: n < 3 ? "c\(n)" : nil))
        }
        let search = store(harness)
        search.send(action: .setText("a"))
        await search.send(action: .submit)?.value
        let older = search.send(action: .loadOlder)
        search.send(action: .loadOlder)
        search.send(action: .loadOlder)
        gate.continuation.yield(())
        await older?.value
        #expect(count.withLock { $0 } == 2)
        #expect(search.state.items.count == 2)
    }

    @Test("語や種類を変えると前の取得を取り消し、古い応答の結果を捨てる")
    func staleResponseIsDropped() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let gate = AsyncStream<Void>.makeStream()
        let started = AsyncStream<String>.makeStream()
        let begun = Mutex<Set<String>>([])
        defer { gate.continuation.finish(); started.continuation.finish() }
        harness.stub { request in
            let q = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "q" }?.value
            begun.withLock { _ = $0.insert(q ?? "") }
            started.continuation.yield(q ?? "")
            if q == "old" {
                for await _ in gate.stream { break }
                return (200, [:], Self.page([Self.messageJSON("stale")]))
            }
            return (200, [:], Self.page([Self.messageJSON("fresh")]))
        }
        var iterator = started.stream.makeAsyncIterator()
        let search = store(harness)
        search.send(action: .setText("old"))
        let stale = search.send(action: .submit)
        Task { await stale?.value; if !begun.withLock({ $0.contains("old") }) { started.continuation.finish() } }
        // 旧い要求が通信を始めてから、語を変える。
        try #require(await iterator.next() == "old")
        search.send(action: .setText("new"))
        let fresh = search.send(action: .submit)
        Task { await fresh?.value; if !begun.withLock({ $0.contains("new") }) { started.continuation.finish() } }
        try #require(await iterator.next() == "new")
        await fresh?.value
        gate.continuation.yield(())
        await stale?.value
        #expect(search.state.items.map(\.id) == ["fresh"])
        #expect(search.state.phase == .loaded)
    }

    @Test("失敗後は再試行で読み直し、続きの失敗では読んだ結果を残す")
    func retryAfterFailure() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let calls = Mutex(0)
        harness.stub { _ in
            let n = calls.withLock { $0 += 1; return $0 }
            if n == 1 || n == 3 { return (500, [:], Data()) }
            return (200, [:], Self.page([Self.messageJSON("m\(n)")], next: n == 2 ? "c" : nil))
        }
        let search = store(harness)
        search.send(action: .setText("a"))
        await search.send(action: .submit)?.value
        guard case .failed = search.state.phase else { Issue.record("失敗になっていない"); return }
        await search.send(action: .retry)?.value
        #expect(search.state.phase == .loaded && search.state.items.map(\.id) == ["m2"])
        await search.send(action: .loadOlder)?.value
        guard case .failed = search.state.phase else { Issue.record("続きの失敗になっていない"); return }
        #expect(search.state.items.map(\.id) == ["m2"])
        await search.send(action: .retry)?.value
        #expect(search.state.phase == .loaded && search.state.items.map(\.id) == ["m2", "m4"])
    }

    private static func tokyo() -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        return calendar
    }

    @Test("期間は端末の暦の日の0時を、オフセット付きで送る")
    func resolvesPeriods() throws {
        let calendar = Self.tokyo()
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 24, hour: 15)))
        var filters = SearchFilters()
        #expect(filters.resolved(now: now, calendar: calendar).after == nil)
        filters.period = .last7
        #expect(filters.resolved(now: now, calendar: calendar).after == "2026-11-18T00:00:00+09:00")
        filters.period = .last30
        #expect(filters.resolved(now: now, calendar: calendar).after == "2026-10-26T00:00:00+09:00")
        filters.period = .custom
        filters.customAfter = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 1, hour: 20)))
        filters.customEnd = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 30, hour: 3)))
        let custom = filters.resolved(now: now, calendar: calendar)
        #expect(custom.after == "2026-11-01T00:00:00+09:00" && custom.before == "2026-12-01T00:00:00+09:00")
        filters.customAfter = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 2)))
        #expect(filters.hasReversedDays(calendar: calendar))
        #expect(filters.resolved(now: now, calendar: calendar).after == nil)
    }

    @Test("絞り込みを送り、変えると取得し直す")
    func sendsFiltersAndRefetches() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex<[[String: String]]>([])
        harness.stub { request in
            let items = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            requests.withLock { $0.append(Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { $1 })) }
            return (200, [:], Self.page([Self.messageJSON("m1")]))
        }
        let search = store(harness)
        search.send(action: .setText("会議"))
        await search.send(action: .submit)?.value
        var filters = SearchFilters()
        filters.senders = ["u1", "u2"]
        filters.channels = ["c1"]
        filters.involvingMe = true
        filters.excludeBots = true
        await search.send(action: .setFilters(filters))?.value
        let sent = try #require(requests.withLock { $0.last })
        #expect(sent["user_id"] == "u1,u2" && sent["channel_id"] == "c1")
        #expect(sent["involving_me"] == "true" && sent["exclude_bots"] == "true")
        #expect(requests.withLock { $0.count } == 2 && requests.withLock { $0[0]["user_id"] } == nil)
        await search.send(action: .resetFilters)?.value
        #expect(requests.withLock { $0.count } == 3 && requests.withLock { $0[2]["involving_me"] } == nil)
    }

    @Test("閲覧権限を失う前に送った取得の応答でも、そのチャンネルの結果を戻さない")
    func revokedChannelIsNotRestored() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let gate = AsyncStream<Void>.makeStream()
        let started = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish(); started.continuation.finish() }
        harness.stub { _ in
            started.continuation.yield(())
            for await _ in gate.stream { break }
            return (200, [:], Self.page([Self.messageJSON("m1")]))
        }
        let search = store(harness)
        search.send(action: .setText("a"))
        let request = search.send(action: .submit)
        Task { await request?.value; started.continuation.finish() }
        var iterator = started.stream.makeAsyncIterator()
        // 通信が始まってから、権限を失う。
        try #require(await iterator.next() != nil)
        search.revokeChannel(Self.channelID)
        gate.continuation.yield(())
        await request?.value
        #expect(search.state.phase == .loaded && search.state.items.isEmpty)
    }

    @Test("取得済みの同じ語を明示的に送信すると取り直す")
    func resubmitRefetches() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let calls = Mutex(0)
        harness.stub { _ in calls.withLock { $0 += 1 }; return (200, [:], Self.page([Self.messageJSON("m1")])) }
        let search = store(harness)
        search.send(action: .setText("a"))
        await search.send(action: .submit)?.value
        await search.send(action: .submit)?.value
        #expect(calls.withLock { $0 } == 2 && search.state.items.count == 1)
    }
}
