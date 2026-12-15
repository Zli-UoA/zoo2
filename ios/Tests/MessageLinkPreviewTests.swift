import Foundation
import SwiftUI
import Synchronization
import Testing
@testable import Zoo

@MainActor @Suite("リンクの表示とプレビュー")
struct MessageLinkPreviewTests {
    private func wait(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(condition())
    }

    private func contentSize(_ message: Message, workspace: WorkspaceStore, width: CGFloat, type: DynamicTypeSize) -> CGSize {
        let view = MessageContentView(message: message, workspace: workspace, renderState: MessageRenderState(), isVisible: false)
            .environment(\.dynamicTypeSize, type)
        let controller = UIHostingController(rootView: view)
        let size = controller.sizeThatFits(in: CGSize(width: width, height: 10_000))
        controller.view.frame = CGRect(origin: .zero, size: size)
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        return size
    }

    @Test("内部カードは文章量で高さを変え、再表示の読み込み中は前の寸法を保つ", arguments: [CGFloat(280), 390], [DynamicTypeSize.large, .accessibility3])
    func internalLayout(width: CGFloat, type: DynamicTypeSize) async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        let channel = try #require(workspace.channels.first { $0.id == PreviewChatClient.channelID })
        let url = try #require(MessageLink.url(serverURL: client.serverURL, channelID: channel.id, messageID: PreviewChatClient.messageID))
        let source = Message(id: "layout", user_id: client.currentUser.id, channel_id: channel.id,
                             content: url.absoluteString, created_at: "2026-11-30T00:00:00Z")
        let label = workspace.shortLinkLabel(url)
        let work = Task { await workspace.linkedMessages.watch(channelID: channel.id, messageID: PreviewChatClient.messageID) }
        defer { work.cancel() }
        try await wait { if case .found = workspace.linkedMessages.state(channelID: channel.id, messageID: PreviewChatClient.messageID)?.status { return true }; return false }
        let state = try #require(workspace.linkedMessages.state(channelID: channel.id, messageID: PreviewChatClient.messageID))
        guard case .found(var linked) = state.status else { return }
        linked.content = "短い本文"
        state.status = .found(linked)
        let short = contentSize(source, workspace: workspace, width: width, type: type)
        linked.content = String(repeating: "長い本文の折り返しを確認します。", count: 30)
        linked.display_data?.author = .init(id: "author", user_name: "author", display_name: String(repeating: "長い投稿者名", count: 10), avatar_url: nil)
        state.status = .found(linked)
        #expect(workspace.shortLinkLabel(url) == label)
        let loaded = contentSize(source, workspace: workspace, width: width, type: type)
        #expect(loaded.height > short.height)
        state.status = .loading
        #expect(abs(loaded.height - contentSize(source, workspace: workspace, width: width, type: type).height) < 1)
        state.status = .missing
        #expect(workspace.shortLinkLabel(url) == nil)
        state.status = .found(linked)
        #expect(workspace.shortLinkLabel(url) == label)
        work.cancel(); await work.value
        #expect(abs(loaded.height - contentSize(source, workspace: workspace, width: width, type: type).height) < 1)
    }

    @Test("外部カードも文章量で高さを変え、再表示の寸法を保つ", arguments: [CGFloat(280), 390], [DynamicTypeSize.large, .accessibility3])
    func externalLayout(width: CGFloat, type: DynamicTypeSize) {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let url = URL(string: "https://example.test/doc")!
        let source = Message(id: "layout", user_id: client.currentUser.id, channel_id: PreviewChatClient.channelID,
                             content: url.absoluteString, created_at: "2026-11-30T00:00:00Z")
        let state = workspace.linkPreviews.state(for: url)
        state.data = LinkPreviewData(title: "資料", description: nil, thumbnail: nil, icon: nil, sitename: "資料")
        let short = contentSize(source, workspace: workspace, width: width, type: type)
        state.data = nil
        #expect(abs(short.height - contentSize(source, workspace: workspace, width: width, type: type).height) < 1)
        state.data = LinkPreviewData(title: String(repeating: "長いタイトル", count: 20),
            description: String(repeating: "長い説明文", count: 30), thumbnail: nil, icon: nil, sitename: "資料")
        let loaded = contentSize(source, workspace: workspace, width: width, type: type)
        #expect(loaded.height > short.height)
        state.data = nil
        #expect(abs(loaded.height - contentSize(source, workspace: workspace, width: width, type: type).height) < 1)
    }

    @Test("コード・plain・サイレントリンクを除き、重複排除して3件まで表示する")
    func urls() {
        let document = MfmDocument("`https://code.test` <plain>https://plain.test</plain> ?[秘密](https://silent.test) **[資料](https://a.test)** https://a.test https://b.test https://c.test https://d.test")
        #expect(MessageLinks.urls(in: document).map(\.host) == ["a.test", "b.test", "c.test"])
        #expect(MessageLinks.urls(in: document, previewsOnly: false).first?.host == "silent.test")
        #expect(MessageLinks.safeURL("https://name:password@example.test") == nil)
        #expect(MessageLinks.safeURL("javascript:alert(1)") == nil)
    }

    @Test("暗号文・暗号化履歴・アプリ部品の本文を抜粋しない")
    func excerpts() {
        var row = Message(id: "m", user_id: "u", channel_id: "c", content: "秘密の本文", created_at: "2026-11-29T00:00:00Z")
        #expect(MessageLinks.excerpt(row, encrypted: true) == "このメッセージは暗号化されています")
        row.ciphertext = CiphertextText("{}")
        #expect(MessageLinks.excerpt(row, encrypted: false) == "このメッセージは暗号化されています")
        row.ciphertext = nil; row.components = .object(["flags": .number(32768), "components": .array([.object(["type": .number(10), "content": .string("部品")])])])
        #expect(MessageLinks.excerpt(row, encrypted: false) == "アプリのメッセージ")
        row.components = .array([]); row.content = "**資料**はこちら"
        #expect(MessageLinks.excerpt(row, encrypted: false) == "資料はこちら")
    }

    @Test("本文中のURLを短縮し、指定したリンク名は保つ")
    func inlineLabels() {
        let url = "https://zoo.test/channels/11111111-1111-4111-8111-111111111111"
        let document = MfmNativeState(content: "\(url) [資料](\(url)) [\(url)](\(url))")
        let key = MfmRenderKey(fontSize: 17, width: 320, dark: false, emojis: [], mentions: [:], channels: [:], restrictedMentions: false,
                               revealed: [], locale: "ja_JP", timeZone: "Asia/Tokyo", linkLabels: [url: "#開発"])
        let text = document.prepare(key: key, images: [:]).map(\.accessibilityLabel).joined()
        #expect(text == "#開発 資料 #開発")
    }

    @Test("投稿者を表示用DTOから復元する", arguments: [false, true])
    func displayAuthor(string: Bool) throws {
        let json = #"{"author":{"id":"u","user_name":"haru","display_name":"はる","is_bot":false}}"#
        let bytes = string ? try JSONEncoder().encode(json) : Data(json.utf8)
        let data = try JSONDecoder().decode(MessageDisplayData.self, from: bytes)
        #expect(data.author?.name == "はる")
    }

    @Test("転送先のJSONBを配列と文字列の両方から読み取る", arguments: [false, true])
    func forwardedIDs(string: Bool) throws {
        let ids = string ? JSONValue.string("[\"original\"]") : .array([.string("original")])
        let data = try JSONEncoder().encode(JSONValue.object([
            "id": .string("m"), "user_id": .string("u"), "channel_id": .string("c"),
            "content": .string(""), "created_at": .string("2026-11-29T00:00:00Z"), "forwarded_message_ids": ids
        ]))
        let message = try JSONDecoder().decode(Message.self, from: data)
        #expect(message.forwarded_message_ids == ["original"])
        #expect(MessageLinks.excerpt(message, encrypted: false) == "メッセージを転送しました")
    }

    @Test("外部プレビューの重複取得を共有し、認証を送らない")
    func sharedExternalRequests() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
            #expect(request.value(forHTTPHeaderField: "Referer") == nil)
            let path = request.url!.path
            counts.withLock { $0[path, default: 0] += 1 }
            if path == "/summaly-endpoint" || path == "/media-proxy-endpoint" {
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/\(path == "/summaly-endpoint" ? "summaly" : "proxy")".utf8))
            }
            return (200, [:], Data(#"{"title":"資料","description":"説明","thumbnail":"https://image.test/p.png"}"#.utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport)
        defer { store.close() }
        let url = URL(string: "https://example.test/doc")!
        let first = Task { await store.watch(url) }
        let second = Task { await store.watch(url) }
        defer { first.cancel(); second.cancel() }
        try await wait { store.state(for: url).data != nil }
        #expect(store.state(for: url).data?.title == "資料")
        #expect(counts.withLock { $0["/summaly"] } == 1)
        #expect(counts.withLock { $0["/summaly-endpoint"] } == 1)
        first.cancel(); await first.value
        #expect(store.state(for: url).data?.title == "資料")
        second.cancel(); await second.value
        let third = Task { await store.watch(url) }
        third.cancel(); await third.value
        #expect(counts.withLock { $0["/summaly"] } == 1)
    }

    @Test("DMで取得に失敗しても公開カードを復元し、空の正常応答なら保存を消す", arguments: [400, 200])
    func storedPreviewAfterPrivateResponse(status: Int) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let cache = try await SyncCache.open(inMemory: true)
        let user = Person(id: "利用者", user_name: "sakura", display_name: "さくら")
        let lease = try await cache.activate(connection: "connection", user: user)
        let url = URL(string: "https://example.test/doc")!
        let now = Date(timeIntervalSince1970: 1000)
        try await cache.storeLinkPreview(CachedLinkPreview(data: LinkPreviewData(title: "資料"),
            checkedAt: now.addingTimeInterval(301), mediaEndpoint: nil), for: url, lease: lease)

        let requests = Mutex(0)
        harness.stub { request in
            if request.url?.path.hasSuffix("-endpoint") == true {
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            }
            requests.withLock { $0 += 1 }
            return (status, [:], Data("{}".utf8))
        }
        let sync = SyncSession(cache: cache, lease: lease)
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, sync: sync, now: { now })
        defer { store.close() }
        let privateWatch = Task { await store.watch(url) }
        defer { privateWatch.cancel() }
        let state = store.state(for: url)
        try await wait { state.lastAttemptAt == now }
        #expect(state.data?.title == nil)
        privateWatch.cancel()
        await privateWatch.value

        let publicWatch = Task { await store.watch(url, persist: true) }
        defer { publicWatch.cancel() }
        if status == 400 {
            try await wait { state.data?.title == "資料" }
            #expect(state.lastAttemptAt == now)
        } else {
            #expect(try await cache.loadLinkPreview(url, lease: lease) == nil)
        }
        #expect(requests.withLock { $0 } == 1)
    }

    @Test("外部カードを端末から復元し、保存対象外のカードとログアウト済みのカードは復元しない")
    func persistsExternalPreviews() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let folder = AttachmentFile(url: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        defer { withExtendedLifetime(folder) {} }
        try FileManager.default.createDirectory(at: folder.url, withIntermediateDirectories: true)
        let path = folder.url.appendingPathComponent("test.store")
        let user = Person(id: "利用者", user_name: "sakura", display_name: "さくら")
        let database = try await SyncCache.open(url: path)
        let lease = try await database.activate(connection: "connection", user: user)
        let sync = SyncSession(cache: database, lease: lease)
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, sync: sync)
        defer { store.close() }
        let publicURL = URL(string: "https://example.test/public")!
        let privateURL = URL(string: "https://example.test/private")!
        let media = URL(string: "https://api.test.invalid/media")!
        harness.stub { request in
            switch request.url?.path {
            case "/summaly-endpoint":
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            case "/media-proxy-endpoint":
                return (200, ["Content-Type": "text/plain"], Data(media.absoluteString.utf8))
            default:
                return (200, [:], Data(#"{"title":"資料","thumbnail":"https://img.test/image.png"}"#.utf8))
            }
        }
        let publicWatch = Task { await store.watch(publicURL, persist: true) }
        let privateWatch = Task { await store.watch(privateURL) }
        defer { publicWatch.cancel(); privateWatch.cancel() }
        try await wait { store.state(for: publicURL).data != nil && store.state(for: privateURL).data != nil }
        #expect(try await database.loadLinkPreview(privateURL, lease: lease) == nil)
        publicWatch.cancel(); privateWatch.cancel()
        await publicWatch.value; await privateWatch.value
        store.close()

        let reopened = try await SyncCache.open(url: path)
        let nextLease = try await reopened.activate(connection: "connection", user: user)
        let nextSync = SyncSession(cache: reopened, lease: nextLease)
        let next = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, sync: nextSync)
        defer { next.close() }
        let proxyRequests = Mutex(0)
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        let newMedia = URL(string: "https://api.test.invalid/new-media")!
        harness.stub { request in
            switch request.url?.path {
            case "/summaly-endpoint":
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            case "/media-proxy-endpoint":
                let count = proxyRequests.withLock { $0 += 1; return $0 }
                if count == 1 { try await Task.sleep(for: .seconds(60)) }
                for await _ in release.stream { break }
                return (200, ["Content-Type": "text/plain"], Data(newMedia.absoluteString.utf8))
            default:
                Issue.record("保存済みカードのメタデータを再取得しました")
                throw URLError(.notConnectedToInternet)
            }
        }
        let restore = Task { await next.watch(publicURL, persist: true) }
        defer { restore.cancel() }
        try await wait { next.state(for: publicURL).data != nil }
        #expect(next.state(for: publicURL).data?.title == "資料")
        #expect(next.state(for: publicURL).mediaEndpoint == nil)
        #expect(next.state(for: publicURL).cachedMediaEndpoint == media)
        try await wait { proxyRequests.withLock { $0 } == 1 }
        restore.cancel()
        await restore.value
        let revisit = Task { await next.watch(publicURL, persist: true) }
        defer { revisit.cancel() }
        try await wait { proxyRequests.withLock { $0 } == 2 }
        release.continuation.finish()
        try await wait { next.state(for: publicURL).mediaEndpoint == newMedia }
        #expect(next.state(for: publicURL).cachedMediaEndpoint == nil)

        let anotherAccount = try await reopened.activate(connection: "別の接続", user: user)
        #expect(try await reopened.loadLinkPreview(publicURL, lease: anotherAccount) == nil)
        try await nextSync.close().value
        let afterLogout = try await reopened.activate(connection: "connection", user: user)
        #expect(try await reopened.loadLinkPreview(publicURL, lease: afterLogout) == nil)
    }

    @Test("内部リンクは外部プレビューへ送らず、キャンセル済みの行も取得しない")
    func excludesInternalRequests() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in Issue.record("不要な外部通信"); return (500, [:], Data()) }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport)
        defer { store.close() }
        await store.watch(URL(string: harness.client.serverURL + "/channels/11111111-1111-4111-8111-111111111111")!)
        let work = Task { await store.watch(URL(string: "https://example.test")!) }
        work.cancel(); await work.value
    }

    @Test("画像は安全なプロクシ経由に限定する")
    func images() throws {
        #expect(LinkPreviewStore.proxyURL(endpoint: nil, source: URL(string: "https://image.test/a")) == nil)
        #expect(LinkPreviewStore.proxyURL(endpoint: URL(string: "http://proxy.test"), source: URL(string: "https://image.test/a")) == nil)
        let url = try #require(LinkPreviewStore.proxyURL(endpoint: URL(string: "https://proxy.test/image?static=1&preview=1"), source: URL(string: "https://image.test/a?x=1")))
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(query.map(\.name) == ["url"])
        #expect(query.first?.value == "https://image.test/a?x=1")
    }

    @Test("本文を併記する部品やボタンは、本文の抜粋を保つ")
    func appBodySource() {
        var row = Message(id: "m", user_id: "u", channel_id: "c", content: "本文", created_at: "2026-11-29T00:00:00Z")
        row.components = .object(["flags": .number(0), "components": .array([.object(["type": .number(10), "content": .string("部品")])])])
        row.card = #"{"title":"カード"}"#
        #expect(MessageLinks.excerpt(row, encrypted: false) == "本文")
        row.components = nil; row.card = "not json"
        row.app_blocks = .array([.object(["type": .string("button"), "label": .string("実行"), "action_id": .string("go")])])
        #expect(MessageLinks.excerpt(row, encrypted: false) == "本文")
        row.app_blocks = .array([.object(["type": .string("card"), "card": .object(["title": .string("カード")])])])
        #expect(MessageLinks.excerpt(row, encrypted: false) == "アプリのメッセージ")
    }

    @Test("画像設定だけの一時障害から復帰し、成功済み設定を取り直さない")
    func endpointRecovery() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let path = request.url!.path
            let count = counts.withLock { counts in counts[path, default: 0] += 1; return counts[path]! }
            if path == "/media-proxy-endpoint" && count == 1 { return (503, [:], Data()) }
            if path.hasSuffix("-endpoint") { return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/\(path == "/summaly-endpoint" ? "summaly" : "proxy")".utf8)) }
            return (200, [:], Data(#"{"title":"資料"}"#.utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(10))
        defer { store.close() }
        let url = URL(string: "https://example.test/doc")!
        let work = Task { await store.watch(url) }
        defer { work.cancel() }
        try await wait { store.state(for: url).mediaEndpoint != nil }
        #expect(counts.withLock { $0["/summaly-endpoint"] } == 1)
        #expect(counts.withLock { $0["/media-proxy-endpoint"] } == 2)
        #expect(counts.withLock { $0["/summaly"] } == 1)
    }

    @Test("通常投稿と返信のリンクをElectricの必須条件を満たして取得する", arguments: [false, true])
    func linkedSnapshotContract(reply: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = "11111111-1111-4111-8111-111111111111"
        let id = "22222222-2222-4222-8222-222222222222"
        let parent = "33333333-3333-4333-8333-333333333333"
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
            let headers = ["electric-handle": "contract", "electric-offset": "0_1", "Content-Type": "application/json"]
            if value("subset__where") != nil {
                counts.withLock { $0["subset", default: 0] += 1 }
                // Electricと同じく、件数を指定した要求は並び順がなければ拒否する。
                if value("subset__limit") != nil && (value("subset__order_by") ?? "").trimmingCharacters(in: .whitespaces).isEmpty {
                    return (400, ["Content-Type": "application/json"], Data(#"{"message":"order_by is required when limit or offset is present"}"#.utf8))
                }
                #expect(value("subset__where") == "id = $1")
                #expect(value("subset__limit") == "1")
                let parameters = try JSONDecoder().decode([String: String].self, from: Data((value("subset__params") ?? "{}").utf8))
                #expect(parameters == ["1": id])
                let parentJSON = reply ? "\"\(parent)\"" : "null"
                let data = Data("""
                {"data":[{"key":"m","headers":{"operation":"insert"},"value":{"id":"\(id)","channel_id":"\(channel)","user_id":"u","content":"リンク先の本文","parent_id":\(parentJSON),"created_at":"2026-11-30T00:00:00Z"}}],"metadata":{"xmin":"100","xmax":"150","xip_list":[],"database_lsn":"100"}}
                """.utf8)
                return (200, headers, data)
            }
            if value("offset") == "now" {
                counts.withLock { $0["initial", default: 0] += 1 }
                return (200, headers, Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client, retryDelay: .seconds(60))
        defer { store.close() }
        let work = Task { await store.watch(channelID: channel, messageID: id) }
        defer { work.cancel() }
        try await wait {
            switch store.state(channelID: channel, messageID: id)?.status {
            case .found, .failed: return true
            default: return false
            }
        }
        guard case .found(let message) = store.state(channelID: channel, messageID: id)?.status else {
            Issue.record("Electricの入力検証を通過できず、リンク先を取得できませんでした")
            return
        }
        #expect(message.id == id)
        #expect(message.parent_id == (reply ? parent : nil))
        #expect(message.content == "リンク先の本文")
        #expect(counts.withLock { $0["initial"] } == 1)
        #expect(counts.withLock { $0["subset"] } == 1)
    }

    @Test("同じリンクの接続を共有し、遅いsubset応答で編集・削除を巻き戻さない", arguments: [false, true])
    func snapshotRace(deleted: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let channel = "11111111-1111-4111-8111-111111111111"
        let id = "22222222-2222-4222-8222-222222222222"
        harness.stub { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
            let headers = ["electric-handle": "linked-shape", "electric-offset": "0_1", "Content-Type": "application/json"]
            if value("subset__where") != nil {
                counts.withLock { $0["subset", default: 0] += 1 }
                #expect(value("subset__where") == "id = $1" && value("subset__limit") == "1")
                started.continuation.yield(())
                for await _ in release.stream { break }
                let json = """
                {"data":[{"key":"m","headers":{"operation":"insert"},"value":{"id":"\(id)","channel_id":"\(channel)","user_id":"u","content":"古い本文","created_at":"2026-11-29T00:00:00Z"}}],"metadata":{"xmin":"100","xmax":"150","xip_list":[],"database_lsn":"100"}}
                """
                return (200, headers, Data(json.utf8))
            }
            if value("offset") == "now" {
                counts.withLock { $0["initial", default: 0] += 1 }
                #expect(value("log") == "changes_only")
                return (200, headers, Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            let count = counts.withLock { counts in counts["live", default: 0] += 1; return counts["live"]! }
            if count == 1 {
                for await _ in started.stream { break }
                let operation = deleted ? "delete" : "update"
                let data = Data("[{\"key\":\"m\",\"headers\":{\"operation\":\"\(operation)\",\"txids\":[200],\"lsn\":\"200\"},\"value\":{\"id\":\"\(id)\",\"content\":\"更新済み\"}},{\"headers\":{\"control\":\"up-to-date\"}}]".utf8)
                return (200, headers, data)
            }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client)
        defer { store.close(); started.continuation.finish(); release.continuation.finish() }
        let first = Task { await store.watch(channelID: channel, messageID: id) }
        let second = Task { await store.watch(channelID: channel, messageID: id) }
        defer { first.cancel(); second.cancel() }
        try await wait { counts.withLock { $0["live", default: 0] >= 2 } }
        release.continuation.yield(())
        try await wait {
            switch store.state(channelID: channel, messageID: id)?.status {
            case .missing: return deleted
            case .found(let message): return !deleted && message.content == "更新済み"
            default: return false
            }
        }
        #expect(counts.withLock { $0["initial"] } == 1)
        #expect(counts.withLock { $0["subset"] } == 1)
        first.cancel(); await first.value
        #expect(store.state(channelID: channel, messageID: id) != nil)
        second.cancel(); await second.value
        #expect(store.state(channelID: channel, messageID: id) == nil)
    }

    @Test("一時障害の後から加わったリンクも、共有接続の再開で読み込める")
    func linkedRecovery() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        let channel = "11111111-1111-4111-8111-111111111111"
        let firstID = "22222222-2222-4222-8222-222222222222"
        let secondID = "33333333-3333-4333-8333-333333333333"
        harness.stub { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
            let headers = ["electric-handle": "recovered", "electric-offset": "0_1", "Content-Type": "application/json"]
            if let parameters = value("subset__params") {
                let id = try JSONDecoder().decode([String: String].self, from: Data(parameters.utf8))["1"]!
                counts.withLock { $0["subset", default: 0] += 1 }
                return (200, headers, Data("""
                {"data":[{"key":"\(id)","headers":{"operation":"insert"},"value":{"id":"\(id)","channel_id":"\(channel)","user_id":"u","content":"取得成功","created_at":"2026-11-29T00:00:00Z"}}],"metadata":{"xmin":"100","xmax":"150","xip_list":[],"database_lsn":"100"}}
                """.utf8))
            }
            if value("offset") == "now" {
                let count = counts.withLock { counts in counts["initial", default: 0] += 1; return counts["initial"]! }
                if count == 1 { return (503, [:], Data()) }
                return (200, headers, Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client, retryDelay: .milliseconds(100))
        defer { store.close() }
        let first = Task { await store.watch(channelID: channel, messageID: firstID) }
        defer { first.cancel() }
        try await wait { if case .failed = store.state(channelID: channel, messageID: firstID)?.status { return true }; return false }
        let second = Task { await store.watch(channelID: channel, messageID: secondID) }
        defer { second.cancel() }
        try await wait {
            if case .found = store.state(channelID: channel, messageID: firstID)?.status,
               case .found = store.state(channelID: channel, messageID: secondID)?.status { return true }
            return false
        }
        #expect(counts.withLock { $0["initial"] } == 2)
        #expect(counts.withLock { $0["subset"] } == 2)
    }

    @Test("過去に開いた会話の保存済み行を同期中の行として再利用しない")
    func activeConversationOnly() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        let channel = try #require(workspace.channels.first { $0.id == PreviewChatClient.channelID })
        let conversation = workspace.conversation(for: channel)
        workspace.channelPath = [.channel(channel.id)]
        let work = Task { await conversation.run() }
        defer { work.cancel() }
        try await wait { !conversation.loading }
        #expect(workspace.loadedLinkedMessage(channelID: channel.id, messageID: PreviewChatClient.messageID) != nil)
        workspace.channelPath = [.channel("55555555-5555-4555-8555-555555555555")]
        #expect(workspace.loadedLinkedMessage(channelID: channel.id, messageID: PreviewChatClient.messageID) == nil)
    }

    @Test("外部メタデータは一時障害だけ3回まで再試行する", arguments: [200, 400, 404, 408, 422, 429, 502, 503, 504])
    func metadataRetryLimit(status: Int) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex(0)
        harness.stub { request in
            if request.url!.path.hasSuffix("-endpoint") {
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            }
            requests.withLock { $0 += 1 }
            return (status, [:], Data("not json".utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(1))
        defer { store.close() }
        let url = URL(string: "https://example.test/failure")!
        let work = Task { await store.watch(url) }
        defer { work.cancel() }
        try await wait { store.state(for: url).lastAttemptAt != nil }
        #expect(requests.withLock { $0 } == ([408, 422, 429, 502, 503, 504].contains(status) ? 4 : 1))
        #expect(store.state(for: url).data == nil)
    }

    @Test("64KiBを超えた応答は再試行せず5分間の再取得を抑制する")
    func oversizedMetadata() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex(0)
        var now = Date(timeIntervalSince1970: 1000)
        var clockReads = 0
        harness.stub { request in
            if request.url!.path.hasSuffix("-endpoint") {
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            }
            requests.withLock { $0 += 1 }
            return (200, [:], Data(repeating: 32, count: 65_537))
        }
        let transport = HTTPTransport(session: harness.api.transport.session, maximumResponseBytes: 65_536)
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: transport, retryDelay: .milliseconds(1),
                                     now: { clockReads += 1; return now })
        defer { store.close() }
        let url = URL(string: "https://example.test/oversized")!
        let first = Task { await store.watch(url) }
        try await wait { store.state(for: url).lastAttemptAt != nil }
        #expect(requests.withLock { $0 } == 1)
        #expect(store.state(for: url).data == nil)
        first.cancel(); await first.value
        now.addTimeInterval(299)
        let before = clockReads
        let cached = Task { await store.watch(url) }
        defer { cached.cancel() }
        try await wait { clockReads > before }
        #expect(requests.withLock { $0 } == 1)
    }

    @Test("5分以内の失敗は再取得せず、5分後の成功カードは表示を保って更新する", arguments: [false, true])
    func previewCacheLifetime(failed: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex(0)
        let release = AsyncStream<Void>.makeStream()
        var now = Date(timeIntervalSince1970: 1000)
        var clockReads = 0
        harness.stub { request in
            if request.url!.path.hasSuffix("-endpoint") { return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8)) }
            let count = requests.withLock { value in value += 1; return value }
            if failed && count == 1 { return (400, [:], Data()) }
            if count == 2 { for await _ in release.stream { break } }
            return (200, [:], Data("{\"title\":\"資料\(count)\"}".utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport,
                                     now: { clockReads += 1; return now })
        defer { store.close(); release.continuation.finish() }
        let url = URL(string: "https://example.test/cache")!
        let first = Task { await store.watch(url) }
        try await wait { store.state(for: url).lastAttemptAt != nil }
        first.cancel(); await first.value
        now.addTimeInterval(299)
        let before = clockReads
        let cached = Task { await store.watch(url) }
        try await wait { clockReads > before }
        #expect(requests.withLock { $0 } == 1)
        cached.cancel(); await cached.value
        now.addTimeInterval(2)
        let refresh = Task { await store.watch(url) }
        defer { refresh.cancel() }
        try await wait { requests.withLock { $0 } == 2 }
        #expect(store.state(for: url).data?.title == (failed ? nil : "資料1"))
        release.continuation.yield(())
        try await wait { store.state(for: url).data?.title == "資料2" }
    }

    @Test("プロクシのフォーム形式のクエリでも元URLのプラスを保つ")
    func proxyPlusSigns() throws {
        let source = URL(string: "https://example.test/C++?query=a+b")!
        let url = try #require(LinkPreviewStore.proxyURL(endpoint: URL(string: "https://proxy.test/image"), source: source))
        let encoded = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedQuery)
        let value = try #require(encoded.split(separator: "=", maxSplits: 1).last)
        #expect(String(value).replacingOccurrences(of: "+", with: " ").removingPercentEncoding == source.absoluteString)
    }

    @Test("カード表示中や画像設定の長時間障害でも、期限切れの結果を共有更新する", arguments: [false, true])
    func revalidateWhileSubscribed(mediaFails: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let requests = Mutex(0)
        let release = AsyncStream<Void>.makeStream()
        var now = Date(timeIntervalSince1970: 1000)
        harness.stub { request in
            if mediaFails && request.url!.path == "/media-proxy-endpoint" { return (503, [:], Data()) }
            if request.url!.path.hasSuffix("-endpoint") { return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8)) }
            let count = requests.withLock { value in value += 1; return value }
            if count == 2 { for await _ in release.stream { break } }
            return (200, [:], Data("{\"title\":\"資料\(count)\"}".utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(1), now: { now })
        defer { store.close(); release.continuation.finish() }
        let url = URL(string: "https://example.test/shared-cache")!
        let first = Task { await store.watch(url) }
        defer { first.cancel() }
        try await wait { store.state(for: url).data?.title == "資料1" }
        now.addTimeInterval(301)
        let second = Task { await store.watch(url) }
        defer { second.cancel() }
        try await wait { requests.withLock { $0 } == 2 }
        let third = Task { await store.watch(url) }
        defer { third.cancel() }
        #expect(store.state(for: url).data?.title == "資料1")
        release.continuation.yield(())
        try await wait { store.state(for: url).data?.title == "資料2" }
        #expect(requests.withLock { $0 } == 2)
    }

    @Test("数字だけの投稿IDと親IDはWebの引用符の有無にかかわらず桁を保つ", arguments: ["", "%22"])
    func numericIDs(quote: String) throws {
        let channel = "11111111-1111-4111-8111-111111111111"
        let message = "12345678901234567890123456789012"
        let thread = "01234567890123456789012345678901"
        let base = "https://zoo.test/channels/\(channel)"
        let url = try #require(URL(string: "\(base)?thread=\(quote)\(thread)\(quote)&message=\(quote)\(message)\(quote)"))
        let expected = MessageLink.Target(channelID: channel, messageID: message, threadID: thread)
        #expect(MessageLink.target(url, serverURL: "https://zoo.test") == expected)
        let malformed = try #require(URL(string: "\(base)?message=%22\(message)"))
        #expect(MessageLink.target(malformed, serverURL: "https://zoo.test")?.invalid == true)
    }

    @Test("異なる表記のUUIDをそのまま移動先に渡し、不正な投稿指定を拒む", arguments: [
        "22222222222242228222222222222222", "urn:uuid:22222222-2222-4222-8222-222222222222",
        "{22222222-2222-4222-8222-222222222222}", "URN:UUID:22222222-2222-4222-8222-222222222222"
    ])
    func compactIDs(message: String) throws {
        let channel = "11111111-1111-4111-8111-111111111111"
        let thread = "33333333333343338333333333333333"
        let url = try #require(MessageLink.url(serverURL: "https://zoo.test", channelID: channel, messageID: message, threadID: thread))
        #expect(MessageLinks.forwardContent(url: url, comment: "  ") == url.absoluteString)
        let content = MessageLinks.forwardContent(url: url, comment: "  共有します\n確認してください  ")
        #expect(content == url.absoluteString + "\n共有します\n確認してください")
        #expect(MessageLink.target(url, serverURL: "https://zoo.test") == MessageLink.Target(channelID: channel, messageID: message, threadID: thread))
        let malformed = URL(string: "https://zoo.test/channels/\(channel)?message=invalid")!
        #expect(MessageLink.target(malformed, serverURL: "https://zoo.test")?.invalid == true)
        #expect(MessageLinks.validID(String(repeating: "g", count: 32)) == false)
        #expect(!MessageLinks.validID("urn:uuid:22222222-2222-4222-8222-22222222222/"))
    }

    @Test("カードを優先して取得を3件に制限し、表示名付きの残りのリンクを取得しない")
    func boundedLinkSelection() {
        let channel = "11111111-1111-4111-8111-111111111111"
        let urls = (1...10).map { "https://zoo.test/channels/\(channel)?message=" + String(format: "22222222-2222-4222-8222-%012d", $0) }
        let named = MfmDocument(urls.enumerated().map { "[資料\($0.offset)](\($0.element))" }.joined(separator: " "))
        #expect(MessageLinks.fetchedTargets(in: named, serverURL: "https://zoo.test").map(\.messageID) == urls.prefix(3).map { MessageLink.target(URL(string: $0)!, serverURL: "https://zoo.test")!.messageID })
        let external = "https://a.test https://b.test https://c.test "
        #expect(MessageLinks.fetchedTargets(in: MfmDocument(external + named.source), serverURL: "https://zoo.test").isEmpty)
        #expect(MessageLinks.fetchedTargets(in: MfmDocument(external + urls.joined(separator: " ")), serverURL: "https://zoo.test").isEmpty)
    }

    @Test("暗号化フラグが格下げされたedmの旧投稿を外部取得と抜粋から保護する")
    func downgradedDM() {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let channel = Channel(id: "c", channel_name: "edm:alice:bob", is_private: true, is_dm: true, encrypted: false)
        let message = Message(id: "m", user_id: "u", channel_id: "c", content: "秘密のURL https://example.test", created_at: "2026-11-30T00:00:00Z")
        #expect(workspace.linkChannelEncrypted(channel))
        #expect(MessageLinks.excerpt(message, encrypted: workspace.linkChannelEncrypted(channel)) == "このメッセージは暗号化されています")
    }

    private func linkedSnapshot(channel: String, id: String, content: String = "本文") -> Data {
        Data("""
        {"data":[{"key":"m","headers":{"operation":"insert"},"value":{"id":"\(id)","channel_id":"\(channel)","user_id":"u","content":"\(content)","created_at":"2026-11-30T00:00:00Z"}}],"metadata":{"xmin":"100","xmax":"150","xip_list":[],"database_lsn":"100"}}
        """.utf8)
    }

    @Test("リンクの403と404で保存キャッシュと画面の権限を失効させる", arguments: [403, 404])
    func linkedAccessRevocation(status: Int) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = "11111111-1111-4111-8111-111111111111"
        let cache = try await SyncCache.open(inMemory: true)
        let lease = try await cache.activate(connection: SyncCache.connectionKey(harness.api.settings), user: Person(id: "u", user_name: "you", display_name: "あなた"))
        let sync = SyncSession(cache: cache, lease: lease)
        let key = "messages-v2:" + channel
        try await cache.store(Data("以前の会話".utf8), resource: key, channelID: channel, lease: lease)
        var revoked = false
        sync.onChannelRevoked = { id, _ in revoked = id == channel }
        harness.stub { _ in (status, [:], Data()) }
        let demand = LinkedMessageDemand()
        demand.add("22222222-2222-4222-8222-222222222222")
        defer { demand.finish() }
        await #expect(throws: (any Error).self) {
            try await NativeChatClient(api: harness.api, sync: sync).observeLinkedMessages(channelID: channel, demand: demand) { _, _ in }
        }
        #expect(revoked && sync.isRevoked(channel))
        #expect(try await cache.load(key, lease: lease) == nil)
    }

    @Test("古い世代の404で再参加後の会話を失効させない")
    func staleLinkedRevocation() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = "11111111-1111-4111-8111-111111111111"
        let cache = try await SyncCache.open(inMemory: true)
        let lease = try await cache.activate(connection: SyncCache.connectionKey(harness.api.settings), user: Person(id: "u", user_name: "you", display_name: "あなた"))
        let sync = SyncSession(cache: cache, lease: lease)
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { _ in
            started.continuation.yield(())
            for await _ in release.stream { break }
            return (404, [:], Data())
        }
        let demand = LinkedMessageDemand()
        let work = Task { try await NativeChatClient(api: harness.api, sync: sync).observeLinkedMessages(channelID: channel, demand: demand) { _, _ in } }
        defer { work.cancel(); demand.finish() }
        for await _ in started.stream { break }
        try await sync.revokeChannel(channel)
        try await sync.authorizeChannel(channel, version: sync.channelVersion(channel))
        try await cache.store(Data("新しい会話".utf8), resource: "fresh", channelID: channel, lease: lease)
        release.continuation.yield(())
        _ = await work.result
        #expect(!sync.isRevoked(channel))
        #expect(try await cache.load("fresh", lease: lease) == Data("新しい会話".utf8))
    }

    @Test("SSEの502や同期直後の切断から同じ同期位置でJSONへ切り替える", arguments: [false, true])
    func linkedSSEFallback(shortLived: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = "11111111-1111-4111-8111-111111111111"
        let id = "22222222-2222-4222-8222-222222222222"
        let snapshot = linkedSnapshot(channel: channel, id: id)
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            func value(_ key: String) -> String? { query.first { $0.name == key }?.value }
            let headers = ["electric-handle": "h", "electric-offset": "0_1", "Content-Type": "application/json"]
            if value("subset__where") != nil {
                counts.withLock { $0["subset", default: 0] += 1 }
                return (200, headers, snapshot)
            }
            if value("offset") == "now" {
                counts.withLock { $0["initial", default: 0] += 1 }
                return (200, headers, Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            if value("live_sse") == "true" {
                counts.withLock { $0["sse", default: 0] += 1 }
                if shortLived {
                    return (200, ["Content-Type": "text/event-stream", "electric-handle": "h"],
                            Data("data: {\"headers\":{\"control\":\"up-to-date\",\"global_last_seen_lsn\":\"123\"}}\n\n".utf8))
                }
                return (502, [:], Data())
            }
            let count = counts.withLock { counts in counts["poll", default: 0] += 1; return counts["poll"]! }
            if count == 1 {
                #expect(value("offset") == (shortLived ? "123_0" : "0_1"))
                return (200, headers, Data(#"[{"key":"m","headers":{"operation":"update"},"value":{"content":"更新済み"}},{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client)
        defer { store.close() }
        let work = Task { await store.watch(channelID: channel, messageID: id) }
        defer { work.cancel() }
        try await wait { if case .found(let message) = store.state(channelID: channel, messageID: id)?.status { return message.content == "更新済み" }; return false }
        #expect(counts.withLock { $0["initial"] } == 1)
        #expect(counts.withLock { $0["subset"] } == 1)
        #expect(counts.withLock { $0["sse"] } == 3)
    }

    @Test("取得対象外の暗号文を受信してもチャンネルの暗号化履歴を保持する")
    func unrequestedCiphertext() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channel = "11111111-1111-4111-8111-111111111111"
        let id = "22222222-2222-4222-8222-222222222222"
        let snapshot = linkedSnapshot(channel: channel, id: id)
        let release = AsyncStream<Void>.makeStream()
        let liveCount = Mutex(0)
        defer { release.continuation.finish() }
        harness.stub { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            func value(_ key: String) -> String? { query.first { $0.name == key }?.value }
            let headers = ["electric-handle": "h", "electric-offset": "0_1", "Content-Type": "application/json"]
            if value("subset__where") != nil { return (200, headers, snapshot) }
            if value("offset") == "now" { return (200, headers, Data(#"[{"headers":{"control":"up-to-date"}}]"#.utf8)) }
            let count = liveCount.withLock { value in value += 1; return value }
            if count == 1 {
                for await _ in release.stream { break }
                return (200, headers, Data(#"[{"key":"other","headers":{"operation":"insert"},"value":{"id":"other","ciphertext":"{}"}},{"headers":{"control":"up-to-date"}}]"#.utf8))
            }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client)
        defer { store.close() }
        let work = Task { await store.watch(channelID: channel, messageID: id) }
        defer { work.cancel() }
        try await wait { if case .found = store.state(channelID: channel, messageID: id)?.status { return true }; return false }
        release.continuation.yield(())
        try await wait { store.encryptedChannelIDs.contains(channel) }
        if case .found(let message) = store.state(channelID: channel, messageID: id)?.status {
            #expect(MessageLinks.excerpt(message, encrypted: store.encryptedChannelIDs.contains(channel)) == "このメッセージは暗号化されています")
        } else { Issue.record("取得済みの行が失われました") }
    }

    @Test("同時チャンネル上限を守り、購読終了で待機中のリンクを開始する")
    func channelConnectionLimit() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let channels = (1...3).map { String(format: "11111111-1111-4111-8111-%012d", $0) }
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let channel = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems!.first { $0.name == "channel_id" }!.value!
            counts.withLock { $0[channel, default: 0] += 1 }
            try await Task.sleep(for: .seconds(60))
            throw CancellationError()
        }
        let store = LinkedMessages(client: harness.client, maxChannels: 2)
        defer { store.close() }
        let tasks = channels.map { channel in Task { await store.watch(channelID: channel, messageID: "22222222-2222-4222-8222-222222222222") } }
        defer { tasks.forEach { $0.cancel() } }
        try await wait { counts.withLock { $0.values.reduce(0, +) } == 2 }
        #expect(counts.withLock { $0.count } == 2)
        let waiting = try #require(channels.first { channel in counts.withLock { $0[channel] == nil } })
        let first = try #require(channels.firstIndex { channel in counts.withLock { $0[channel] != nil } })
        tasks[first].cancel(); await tasks[first].value
        try await wait { counts.withLock { $0[waiting] } == 1 }
    }

}
