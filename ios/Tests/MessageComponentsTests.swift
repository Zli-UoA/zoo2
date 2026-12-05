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

    @Test("名前の type を数値にし、読めない部品を捨てる")
    func normalizesTypes() throws {
        let value = document([
            .object(["type": .string("text_display"), "content": .string("名前")]),
            .object(["type": .number(10.5)]),
            .object(["type": .string("unknown")]),
            .object(["type": .bool(true)]),
            .string("not an object"),
            .object(["type": .number(1000), "text": .string("未対応")]),
        ])
        let parsed = try #require(MessageComponents.parse(value))
        #expect(parsed.components.map(\.type) == [10, 1000])
        #expect(parsed.components[0].content == "名前")
        #expect(parsed.hidesContent)
    }

    @Test("文書の形が崩れていれば読まず、フラグがなければ本文を隠さない")
    func documentBoundaries() throws {
        #expect(MessageComponents.parse(nil) == nil)
        #expect(MessageComponents.parse(.object([:])) == nil)
        #expect(MessageComponents.parse(.array([])) == nil)
        #expect(MessageComponents.parse(.string("  ")) == nil)
        #expect(MessageComponents.parse(.string("{broken")) == nil)
        #expect(MessageComponents.parse(document([])) == nil)
        #expect(MessageComponents.parse(document([.object(["type": .string("nope")])])) == nil)
        let stored = String(decoding: try JSONEncoder().encode(document(flags: 0, [text("文字列")])), as: UTF8.self)
        let parsed = try #require(MessageComponents.parse(.string(stored)))
        #expect(!parsed.hidesContent)
        #expect(MessageComponents.parse(.object(["components": .array([text("a")])]))?.flags == 0)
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

    @Test("色は 0 から 0xFFFFFF の整数だけを読む")
    func accent() {
        func color(_ value: JSONValue) -> UInt32? {
            MessageComponents.accent(Component(type: 17, fields: ["accent_color": value]))
        }
        #expect(color(.number(0xFF8800)) == 0xFF8800)
        #expect(color(.number(0)) == 0)
        #expect(color(.number(0x1000000)) == nil)
        #expect(color(.number(-1)) == nil)
        #expect(color(.number(1.5)) == nil)
        #expect(color(.string("ff8800")) == nil)
    }

    @Test("表・グリッド・ラベルの中の部品を読み、数値と画像の URL を取り出す")
    func structuredFields() throws {
        let table: JSONValue = .object(["type": .number(1009), "header": .bool(true), "page_size": .number(2), "rows": .array([
            .array([.object(["text": .string("名前")]), .object(["text": .string("値")])]),
            .array([.object(["text": .string("a"), "number": .number(3)]), .object(["button": .object(["type": .number(2), "label": .string("開く"), "style": .number(5), "url": .string("https://example.test")])])]),
        ])])
        let grid: JSONValue = .object(["type": .number(1014), "rows": .array([.array([.object(["width": .number(3), "align": .string("center"), "component": text("格子")])])])])
        let label: JSONValue = .object(["type": .number(18), "label": .string("名前"), "component": .object(["type": .number(23), "custom_id": .string("c")])])
        let gallery: JSONValue = .object(["type": .number(12), "items": .array([.object(["media": .object(["url": .string("https://image.test/a.png")]), "description": .string("説明"), "spoiler": .bool(true)])])])
        let parsed = try #require(MessageComponents.parse(document([table, grid, label, gallery])))
        #expect(parsed.components[0].tableRows.count == 2)
        #expect(parsed.components[0].tableRows[1][0].number == 3)
        #expect(parsed.components[0].tableRows[1][1].button?.buttonLabel == "開く")
        #expect(parsed.components[1].gridRows[0][0].width == 3)
        #expect(parsed.components[1].gridRows[0][0].component.content == "格子")
        #expect(parsed.components[2].inner?.type == 23)
        let item = try #require(parsed.components[3].galleryItems.first)
        #expect(item.url == "https://image.test/a.png" && item.description == "説明" && item.spoiler)
    }

    @Test("本文を隠すのは、フラグのある部品が読めるときだけ。読めない部品は card に戻る")
    func bodySource() {
        var row = Message(id: "m", user_id: "u", channel_id: "c", content: "本文", created_at: "2026-11-29T00:00:00Z")
        row.card = #"{"title":"カード"}"#
        row.components = document([text("部品")])
        #expect(MessageLinks.bodySource(row) == .hidden)
        row.components = document(flags: 0, [text("部品")])
        #expect(MessageLinks.bodySource(row) == .text)
        row.components = document([.object(["type": .string("nope")])])
        if case .cards = MessageLinks.bodySource(row) {} else { Issue.record("読めない部品は無視して card に戻る") }
        row.components = document([text("部品")])
        row.ciphertext = CiphertextText("{}")
        #expect(MessageLinks.bodySource(row) == .text)
        #expect(MessageAppContent(row).isEmpty)
    }

    @Test("展開は、部品が読めればカードを無視し、部品を表示する")
    func unfurlComponents() {
        var row = Message(id: "m", user_id: "u", channel_id: "c", content: "", created_at: "2026-11-29T00:00:00Z")
        let value: JSONValue = .array([
            .object(["app_id": .string("a"), "name": .string("部品つき"), "card": .object(["title": .string("無視")]), "components": document([text("展開")])]),
            .object(["app_id": .string("b"), "name": .string("カードだけ"), "card": .object(["title": .string("カード")])]),
            .object(["app_id": .string("c"), "name": .string("読めない"), "components": document([.object(["type": .string("nope")])])]),
        ])
        row.app_unfurls = value
        let content = MessageAppContent(row)
        #expect(content.unfurls.count == 2)
        #expect(content.unfurls[0].document != nil && content.unfurls[0].card == nil)
        #expect(content.unfurls[1].card?.title == "カード")
    }

    @Test("押せない操作部品がある木にだけ、Web 版の案内を出す。リンクボタンは操作に数えない")
    func disabledControls() throws {
        func parse(_ components: [JSONValue]) throws -> [Component] { try #require(MessageComponents.parse(document(components))).components }
        let link: JSONValue = .object(["type": .number(2), "style": .number(5), "label": .string("開く"), "url": .string("https://example.test")])
        let button: JSONValue = .object(["type": .number(2), "label": .string("実行"), "custom_id": .string("go")])
        #expect(!ComponentTreeView.hasDisabledControl(try parse([text("a"), .object(["type": .number(1), "components": .array([link])])])))
        #expect(ComponentTreeView.hasDisabledControl(try parse([.object(["type": .number(1), "components": .array([link, button])])])))
        #expect(ComponentTreeView.hasDisabledControl(try parse([.object(["type": .number(17), "components": .array([.object(["type": .number(18), "label": .string("l"), "component": .object(["type": .number(4), "custom_id": .string("t")])])])])])))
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
