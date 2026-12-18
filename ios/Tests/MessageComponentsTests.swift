import Foundation
import SwiftUI
import Synchronization
import Testing
@testable import Zoo

@MainActor @Suite("メッセージ部品")
struct MessageComponentsTests {
    private func text(_ content: String) -> JSONValue { .object(["type": .number(10), "content": .string(content)]) }
    private func document(flags: Double = 32768, _ components: [JSONValue]) -> JSONValue {
        .object(["flags": .number(flags), "components": .array(components)])
    }

    private func wait(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(condition())
    }

    @Test("部品は 500 件まで、入れ子は深さ 8 まで")
    func limits() throws {
        #expect(MessageComponents.parse(document(Array(repeating: text("a"), count: 500)))?.components.count == 500)
        #expect(MessageComponents.parse(document(Array(repeating: text("a"), count: 501))) == nil)
        func nested(_ depth: Int) -> JSONValue {
            depth == 0 ? text("深い") : .object(["type": .number(17), "components": .array([nested(depth - 1)])])
        }
        func depth(of component: Component) -> Int { 1 + (component.components.map(depth(of:)).max() ?? 0) }
        // 最上位が深さ 0。深さ 8 の部品までを残し、それより深い部品は捨てる。
        let parsed = try #require(MessageComponents.parse(document([nested(12)])))
        #expect(depth(of: parsed.components[0]) == 9)
    }

    @Test("user / channel select の既定値は、同期済みのユーザーとチャンネルから名前を引く")
    func entitySelectDefaults() throws {
        let people = ["u1": Person(id: "u1", user_name: "sakura", display_name: "さくら"),
                      "u2": Person(id: "u2", user_name: "taro", display_name: "太郎")]
        let channels = [Channel(id: "c1", channel_name: "general", description: nil, is_private: false, is_dm: false, archive_at: nil, deleted_at: nil, encrypted: nil),
                        Channel(id: "c2", channel_name: "old", description: nil, is_private: false, is_dm: false, archive_at: nil, deleted_at: "2026-01-01T00:00:00Z", encrypted: nil)]
        func select(_ type: Int, max: Int?, _ ids: [String]) throws -> Component {
            var object: [String: JSONValue] = ["type": .number(Double(type)), "custom_id": .string("x"),
                                               "default_values": .array(ids.map { .object(["id": .string($0), "type": .string("user")]) })]
            if let max { object["max_values"] = .number(Double(max)) }
            return try #require(MessageComponents.parse(document([.object(object)]))).components[0]
        }
        let user = try select(ComponentType.userSelect, max: nil, ["u2", "u1"])
        #expect(ComponentControlView.entityLabels(user, people: people, channels: channels) == ["@taro"])
        let many = try select(ComponentType.userSelect, max: 3, ["u2", "none", "u1"])
        #expect(ComponentControlView.entityLabels(many, people: people, channels: channels) == ["@taro", "@sakura"])
        let channel = try select(ComponentType.channelSelect, max: 2, ["c1", "c2", "u1"])
        #expect(ComponentControlView.entityLabels(channel, people: people, channels: channels) == ["#general"])
        let mention = try select(ComponentType.mentionableSelect, max: nil, ["c1"])
        #expect(ComponentControlView.entityLabels(mention, people: people, channels: channels).isEmpty)
    }

    @Test("画像のプロクシ設定だけを取り、Summaly の設定とメタデータは取らない。一時障害から復帰する")
    func mediaEndpointOnly() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let path = request.url!.path
            let count = counts.withLock { counts in counts[path, default: 0] += 1; return counts[path]! }
            if path == "/media-proxy-endpoint" && count == 1 { return (503, [:], Data()) }
            if path == "/media-proxy-endpoint" { return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/proxy".utf8)) }
            return (200, [:], Data())
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(10))
        defer { store.close() }
        #expect(store.media.status == .unknown)
        // 同時に呼んでも、設定の取得は共有する。
        async let first: Void = store.loadMediaEndpoint()
        async let second: Void = store.loadMediaEndpoint()
        _ = await (first, second)
        #expect(store.media.status == .ready(URL(string: "https://api.test.invalid/proxy")))
        #expect(counts.withLock { $0["/media-proxy-endpoint"] } == 2)
        #expect(counts.withLock { $0["/summaly-endpoint"] } == nil)
        #expect(counts.withLock { $0["/summaly"] } == nil)
        // 取得済みの設定は取り直さない。
        await store.loadMediaEndpoint()
        #expect(counts.withLock { $0["/media-proxy-endpoint"] } == 2)
    }

    @Test("画像だけの表示と外部リンクの表示は、画像プロクシ設定の進行中の要求を共有する")
    func mediaEndpointSharedWithLinkPreview() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        harness.stub { request in
            let path = request.url!.path
            counts.withLock { $0[path, default: 0] += 1 }
            if path.hasSuffix("-endpoint") {
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/\(path == "/summaly-endpoint" ? "summaly" : "proxy")".utf8))
            }
            return (200, [:], Data(#"{"title":"資料"}"#.utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(10))
        defer { store.close() }
        let url = URL(string: "https://example.test/doc")!
        let link = Task { await store.watch(url) }
        defer { link.cancel() }
        async let image: Void = store.loadMediaEndpoint()
        await image
        try await wait { store.state(for: url).mediaEndpoint != nil }
        #expect(counts.withLock { $0["/media-proxy-endpoint"] } == 1)
        #expect(counts.withLock { $0["/summaly-endpoint"] } == 1)
    }

    @Test("Summaly の応答を待たずに画像プロクシ設定を保存し、取り直さない")
    func mediaEndpointSettledBeforeSummaly() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let counts = Mutex<[String: Int]>([:])
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        harness.stub { request in
            let path = request.url!.path
            counts.withLock { $0[path, default: 0] += 1 }
            if path == "/summaly-endpoint" {
                for await _ in release.stream { break }
                return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/summaly".utf8))
            }
            if path == "/media-proxy-endpoint" { return (200, ["Content-Type": "text/plain"], Data("https://api.test.invalid/proxy".utf8)) }
            return (200, [:], Data(#"{"title":"資料"}"#.utf8))
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(10))
        defer { store.close() }
        let link = Task { await store.watch(URL(string: "https://example.test/doc")!) }
        defer { link.cancel() }
        try await wait { counts.withLock { $0["/summaly-endpoint"] } == 1 }
        try await wait { store.media.status == .ready(URL(string: "https://api.test.invalid/proxy")) }
        await store.loadMediaEndpoint()
        await store.loadMediaEndpoint()
        #expect(counts.withLock { $0["/media-proxy-endpoint"] } == 1)
        // 表示中のカードにも、Summaly を待たずに設定が届く。
        #expect(store.state(for: URL(string: "https://example.test/doc")!).mediaEndpoint == URL(string: "https://api.test.invalid/proxy"))
        release.continuation.finish()
    }

    @Test("表示元がなくなったら、画像プロクシ設定の再試行を止める")
    func mediaEndpointRetryStopsWithoutReaders() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let count = Mutex(0)
        let hold = AsyncStream<Void>.makeStream()
        defer { hold.continuation.finish() }
        harness.stub { request in
            if request.url!.path == "/media-proxy-endpoint" {
                let number = count.withLock { $0 += 1; return $0 }
                // 2 回目の要求は、最後の表示元がキャンセルされるまで応答しない（再試行の待機に時間で合わせない）。
                if number == 2 { for await _ in hold.stream { break } }
                return (503, [:], Data())
            }
            return (200, [:], Data())
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(100))
        defer { store.close() }
        let first = Task { await store.loadMediaEndpoint() }
        let second = Task { await store.loadMediaEndpoint() }
        try await wait { count.withLock { $0 } == 1 }
        // 1 つ目が離れても、残りの表示元がある間は続ける。
        first.cancel()
        try await wait { count.withLock { $0 } == 2 }
        second.cancel()
        await first.value; await second.value
        let stopped = count.withLock { $0 }
        try await Task.sleep(for: .milliseconds(500))
        #expect(count.withLock { $0 } == stopped)
        #expect(store.media.status == .unknown)
        // 次に表示された画像が、取り直す。
        let third = Task { await store.loadMediaEndpoint() }
        try await wait { count.withLock { $0 } > stopped }
        third.cancel(); await third.value
    }

    @Test("画像のプロクシが使えないと分かったときは、直接取らずにリンクだけにする")
    func mediaEndpointUnavailable() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            if request.url!.path == "/media-proxy-endpoint" { return (200, ["Content-Type": "text/plain"], Data()) }
            return (200, [:], Data())
        }
        let store = LinkPreviewStore(server: harness.client.serverURL, transport: harness.api.transport, retryDelay: .milliseconds(10))
        defer { store.close() }
        await store.loadMediaEndpoint()
        #expect(store.media.status == .ready(nil))
        #expect(LinkPreviewStore.proxyURL(endpoint: nil, source: URL(string: "https://image.test/a.png")) == nil)
    }

    @Test("全種類の部品を描画できる")
    func rendersEveryType() throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let image: JSONValue = .object(["url": .string("https://image.test/a.png")])
        let components: [JSONValue] = [
            text("**太字**"),
            .object(["type": .number(17), "accent_color": .number(0xFF8800), "title": .string("コンテナ"), "subtitle": .string("補足"), "collapsible": .bool(true), "components": .array([text("中")])]),
            .object(["type": .number(9), "components": .array([text("節")]), "accessory": .object(["type": .number(11), "media": image])]),
            .object(["type": .number(12), "items": .array([.object(["media": image]), .object(["media": image])])]),
            .object(["type": .number(13), "file": .object(["url": .string("attachment://a.pdf")]), "name": .string("a.pdf")]),
            .object(["type": .number(14), "divider": .bool(true), "spacing": .number(2)]),
            .object(["type": .number(1), "components": .array([.object(["type": .number(2), "label": .string("実行"), "custom_id": .string("go")])])]),
            .object(["type": .number(1008), "title": .string("動画"), "video_url": .string("https://video.test/a"), "thumbnail_url": .string("https://image.test/t.png")]),
            .object(["type": .number(1009), "header": .bool(true), "rows": .array([.array([.object(["text": .string("見出し")])]), .array([.object(["text": .string("値")])])])]),
            .object(["type": .number(1010), "level": .string("warning"), "content": .string("注意")]),
            .object(["type": .number(1011), "title": .string("カード"), "body": .string("本文"), "hero_image": image]),
            .object(["type": .number(1012), "cards": .array([.object(["type": .number(1011), "title": .string("一枚目")])])]),
            .object(["type": .number(1013), "chart_type": .string("bar"), "title": .string("棒"), "series": .array([.object(["name": .string("a"), "data": .array([.object(["label": .string("x"), "value": .number(3)])])])])]),
            .object(["type": .number(1013), "chart_type": .string("pie"), "title": .string("円"), "segments": .array([.object(["label": .string("a"), "value": .number(1)])])]),
            .object(["type": .number(1014), "rows": .array([.array([.object(["component": text("左")]), .object(["component": text("右")])])])]),
            .object(["type": .number(1015), "title": .string("計画"), "tasks": .array([.object(["task_id": .string("1"), "title": .string("作業"), "status": .string("complete")])])]),
            .object(["type": .number(1016), "title": .string("作業"), "status": .string("error")]),
            .object(["type": .number(1000), "text": .string("未対応")]),
        ]
        let doc = try #require(MessageComponents.parse(document(components)))
        let message = Message(id: "m", user_id: "u", channel_id: "c", content: "", created_at: "2026-11-29T00:00:00Z")
        let view = ComponentTreeView(document: doc, message: message, workspace: workspace, isVisible: false)
        let controller = UIHostingController(rootView: view)
        let size = controller.sizeThatFits(in: CGSize(width: 390, height: 10_000))
        controller.view.frame = CGRect(origin: .zero, size: size)
        controller.view.layoutIfNeeded()
        #expect(size.height > 200 && size.width > 0)
    }
}
