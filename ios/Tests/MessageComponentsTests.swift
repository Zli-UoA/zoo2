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

    @Test("カテゴリは件数を切り詰めず、dateTimePicker の UNIX 秒は端末のタイムゾーンの日時にする")
    func categoriesAndDateTime() throws {
        let names: [JSONValue] = (0..<250).map { .string("c\($0)") }
        let chart: JSONValue = .object(["type": .number(1013), "chart_type": .string("bar"), "categories": .array(names), "series": .array([])])
        #expect(try #require(MessageComponents.parse(document([chart]))).components[0].categories.count == 250)
        let tokyo = try #require(TimeZone(identifier: "Asia/Tokyo"))
        #expect(ComponentControlView.localDateTime("1700000000", timeZone: tokyo) == "2023-11-15T07:13")
        #expect(ComponentControlView.localDateTime("2026-01-01T09:00", timeZone: tokyo) == "2026-01-01T09:00")
    }

    @Test("横軸のラベルは、幅に収まる数だけに間引く")
    func axisLabelThinning() {
        // 少数なら全て出す。
        #expect(ChartAxis.labelIndices(count: 3, width: 320, minimumLabelWidth: 48) == [0, 1, 2])
        #expect(ChartAxis.labelIndices(count: 0, width: 320, minimumLabelWidth: 48).isEmpty)
        // 1,440 件でも、幅に収まる数（320 / 48 = 6）で、先頭と末尾を含み、昇順で重ならない。
        let many = ChartAxis.labelIndices(count: 1440, width: 320, minimumLabelWidth: 48)
        #expect(many.count == 6 && many.first == 0 && many.last == 1439)
        #expect(many == many.sorted() && Set(many).count == many.count)
        #expect(ChartAxis.labelIndices(count: 10, width: 20, minimumLabelWidth: 48) == [0])
        // ちょうど収まる件数は間引かない。
        #expect(ChartAxis.labelIndices(count: 6, width: 320, minimumLabelWidth: 48).count == 6)
        #expect(ChartAxis.labelIndices(count: 7, width: 320, minimumLabelWidth: 48).count == 6)
    }

    @Test("間引いた横軸の端のラベルは、対応する棒の中心に目盛りを置く")
    func axisLabelPlacement() {
        // 幅 320 の 24 本: 0 時の棒の中心は 10.5、1 時は 23.5。
        #expect(abs(ChartAxis.pointX(index: 0, count: 24, width: 320) - 10.5) < 0.001)
        #expect(abs(ChartAxis.pointX(index: 1, count: 24, width: 320) - 23.5) < 0.001)
        let indices = ChartAxis.labelIndices(count: 24, width: 320, minimumLabelWidth: 48)
        let places = ChartAxis.placements(indices: indices, count: 24, width: 320, labelWidth: 320 / Double(indices.count))
        for place in places {
            // 目盛りは常に対応する棒の中心。ラベルは枠の内側に収まる。
            #expect(place.point == ChartAxis.pointX(index: place.index, count: 24, width: 320))
            #expect(place.center - 320 / Double(indices.count) / 2 >= -0.001 && place.center + 320 / Double(indices.count) / 2 <= 320.001)
        }
        // 先頭は内側へ寄る（中心 ≠ 棒の中心）ので、目盛りで示す。末尾も同じ。
        #expect(places.first!.center > places.first!.point && places.last!.center < places.last!.point)
        // 中ほどのラベルは棒の中心にそのまま置く。
        let wide = ChartAxis.placements(indices: [12], count: 24, width: 320, labelWidth: 40)
        #expect(wide[0].center == wide[0].point)
    }

    @Test("Plan・TaskCard の sources は件数を切り詰めない")
    func taskSourcesAreNotTruncated() throws {
        let sources: [JSONValue] = (0..<30).map { .object(["url": .string("https://example.test/\($0)"), "text": .string("s\($0)")]) }
        let task: JSONValue = .object(["type": .number(1016), "title": .string("作業"), "status": .string("complete"), "sources": .array(sources)])
        let parsed = try #require(MessageComponents.parse(document([task])))
        #expect(parsed.components[0].asTask.sources.count == 30)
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

    @Test("グラフは、サーバーが受け付ける 12 系列まで読む")
    func chartSeriesLimit() throws {
        let series: [JSONValue] = (0..<14).map { .object(["name": .string("s\($0)"), "data": .array([.object(["label": .string("x"), "value": .number(1)])])]) }
        let chart: JSONValue = .object(["type": .number(1013), "chart_type": .string("bar"), "series": .array(series)])
        let parsed = try #require(MessageComponents.parse(document([chart])))
        #expect(parsed.components[0].series.count == 12)
        #expect(parsed.components[0].series.last?.name == "s11")
    }

    @Test("円グラフの分母は、正の合計をそのまま使う")
    func pieTotal() {
        #expect(ComponentChartView.pieTotal([.init(label: "a", value: 0.2), .init(label: "b", value: 0.3)]) == 0.5)
        #expect(ComponentChartView.pieTotal([.init(label: "a", value: -1), .init(label: "b", value: 0)]) == 0)
        #expect(ComponentChartView.pieTotal([.init(label: "a", value: 2), .init(label: "b", value: 3)]) == 5)
    }

    @Test("部品内の空文字は空欄で、投稿用の代替文を出さない。表の見出しも MFM で描く")
    func emptyTextAndMarkupHeader() throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let message = Message(id: "m", user_id: "u", channel_id: "c", content: "", created_at: "2026-11-29T00:00:00Z")
        func size(_ view: some View, in context: ComponentContext) -> CGSize {
            let controller = UIHostingController(rootView: view.environment(\.componentContext, context))
            return controller.sizeThatFits(in: CGSize(width: 48, height: 10_000))
        }
        let context = ComponentContext(message: message, workspace: workspace, isVisible: false, files: [])
        // 代替文が出ると、狭い幅では複数行に折り返す。空欄は 1 行を超えない。
        let line = size(ComponentText(content: "値", path: "0"), in: context).height
        #expect(line > 10)
        #expect(size(ComponentText(content: "", path: "0"), in: context).height <= line)
        // 表の見出しが MFM として描かれることは、UI テスト（`ComponentUITests`）で確かめる。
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
