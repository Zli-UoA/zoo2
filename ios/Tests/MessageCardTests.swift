import Foundation
import Testing
@testable import Zoo

@Suite("連携カードと本文の表示先")
struct MessageCardTests {
    private func card(_ extra: [String: JSONValue] = [:]) -> JSONValue {
        .object(["title": .string("ビルド失敗")].merging(extra) { $1 })
    }

    private func message(content: String = "", card: String? = nil) -> Message {
        var row = Message(id: "m", user_id: "u", channel_id: "c", content: content, created_at: "2026-11-29T00:00:00Z")
        row.card = card
        return row
    }

    private func json(_ value: JSONValue) -> String {
        String(decoding: try! JSONEncoder().encode(value), as: UTF8.self)
    }

    @Test("カードの境界値は Web の parseMessageCard と同じ")
    func cardBoundaries() {
        #expect(MessageCards.parseCard(card()) != nil)
        #expect(MessageCards.parseCard(.object(["title": .string("   ")])) == nil)
        #expect(MessageCards.parseCard(.object(["title": .string(String(repeating: "あ", count: 2000))])) != nil)
        #expect(MessageCards.parseCard(.object(["title": .string(String(repeating: "あ", count: 2001))])) == nil)
        #expect(MessageCards.parseCard(card(["description": .null])) == nil)
        #expect(MessageCards.parseCard(card(["badge": .number(1)])) == nil)
        let field: JSONValue = .object(["title": .string("a"), "value": .string("b")])
        #expect(MessageCards.parseCard(card(["fields": .array(Array(repeating: field, count: 10))]))?.fields.count == 10)
        #expect(MessageCards.parseCard(card(["fields": .array(Array(repeating: field, count: 11))])) == nil)
        #expect(MessageCards.parseCard(card(["fields": .array([.object(["title": .string(String(repeating: "a", count: 101)), "value": .string("b")])])])) == nil)
        #expect(MessageCards.parseCard(card(["fields": .array([.object(["title": .string("a"), "value": .string(String(repeating: "b", count: 4001))])])])) == nil)
        #expect(MessageCards.parseCard(card(["fields": .array([.object(["title": .string("a"), "value": .string("b"), "short": .string("yes")])])])) == nil)
        #expect(MessageCards.parseCard(card(["fields": .array([.object(["title": .string("a"), "value": .string("b"), "url": .number(1)])])])) == nil)
        let parsed = MessageCards.parseCard(card(["fields": .array([.object(["title": .string("a"), "value": .string("b"), "short": .bool(true), "code": .bool(true)])])]))
        #expect(parsed?.fields.first?.short == true && parsed?.fields.first?.code == true)
    }

    @Test("色は good・warning・danger と 6 桁の 16 進だけを読む")
    func colors() {
        #expect(MessageCards.accent("good") == 0x2EB886)
        #expect(MessageCards.accent("warning") == 0xDAA038)
        #expect(MessageCards.accent("danger") == 0xA30200)
        #expect(MessageCards.accent("#FF8800") == 0xFF8800)
        #expect(MessageCards.accent("ff8800") == 0xFF8800)
        #expect(MessageCards.accent("#fff") == nil)
        #expect(MessageCards.accent("#GG8800") == nil)
        #expect(MessageCards.accent("red") == nil)
        #expect(MessageCards.parseCard(card(["color": .string("zzz")]))?.accent == nil)
    }

    @Test("card の列は、単一のカードも {cards} も読み、1 枚でも壊れていれば読まない")
    func cardColumn() {
        #expect(MessageCards.parse(.string(json(card())))?.count == 1)
        #expect(MessageCards.parse(.string(json(.object(["cards": .array([card(), card()])]))))?.count == 2)
        #expect(MessageCards.parse(.string(json(.object(["cards": .array(Array(repeating: card(), count: 101))]))))?.count == 101)
        #expect(MessageCards.parse(.string(json(.object(["cards": .array(Array(repeating: card(), count: 102))])))) == nil)
        #expect(MessageCards.parse(.string(json(.object(["cards": .array([])])))) == nil)
        #expect(MessageCards.parse(.string(json(.object(["cards": .array([card(), .object([:])])])))) == nil)
        #expect(MessageCards.parse(.string("not json")) == nil)
        #expect(MessageCards.parse(.string("")) == nil)
        #expect(MessageCards.parse(nil) == nil)
    }

    @Test("URL は https だけで、認証情報つきは通さない。リンク本文の検証は変えない")
    func httpsOnly() {
        #expect(MessageLinks.httpsURL("https://example.test/a?b=1") != nil)
        #expect(MessageLinks.httpsURL("HTTPS://example.test") != nil)
        #expect(MessageLinks.httpsURL("http://example.test") == nil)
        #expect(MessageLinks.httpsURL("javascript:alert(1)") == nil)
        #expect(MessageLinks.httpsURL("https://user:pass@example.test") == nil)
        #expect(MessageLinks.httpsURL("https://user@example.test") == nil)
        #expect(MessageLinks.httpsURL("https://") == nil)
        #expect(MessageLinks.httpsURL("") == nil)
        #expect(MessageLinks.httpsURL(nil) == nil)
        #expect(MessageLinks.httpsURL("https://example.test/" + String(repeating: "a", count: 4100)) == nil)
        // 本文のリンクは、これまでどおり http も通す。
        #expect(MessageLinks.safeURL("http://example.test") != nil)
    }

    @Test("本文の代わりに何を描くかは、部品・カードのブロック・card の順で決める")
    func bodySource() {
        var row = message(content: "本文", card: json(card()))
        guard case .cards(let cards) = MessageLinks.bodySource(row) else { Issue.record("カードを描くはず"); return }
        #expect(cards.first?.title == "ビルド失敗")
        row.card = "not json"
        #expect(MessageLinks.bodySource(row) == .text)
        row.app_blocks = .array([.object(["type": .string("card"), "card": card()])])
        #expect(MessageLinks.bodySource(row) == .hidden)
        row.app_blocks = .array([.object(["type": .string("button"), "label": .string("実行"), "action_id": .string("go")])])
        #expect(MessageLinks.bodySource(row) == .text)
        // 暗号化チャンネルの行では、カードもブロックも本文の代わりにしない。
        row.card = json(card())
        row.ciphertext = CiphertextText("{}")
        #expect(MessageLinks.bodySource(row) == .text)
        row.ciphertext = nil
        row.epoch = ShapeInteger(1)
        #expect(MessageLinks.bodySource(row) == .text)
    }

    @Test("部品が読めるときは card を無視し、読めないときは card に戻る")
    func componentsOverrideCard() {
        var row = message(content: "本文", card: json(card()))
        row.components = .object(["flags": .number(0), "components": .array([.object(["type": .number(10), "content": .string("部品")])])])
        #expect(MessageLinks.bodySource(row) == .text)
        #expect(MessageAppContent(row).blocks.isEmpty)
        row.components = .object([:])
        if case .cards = MessageLinks.bodySource(row) {} else { Issue.record("読めない部品は、ないものとして card に戻る") }
        row.components = .string("{broken")
        if case .cards = MessageLinks.bodySource(row) {} else { Issue.record("壊れた部品は、ないものとして card に戻る") }
    }

    @Test("本文が空で添付のあるカード付き投稿は、カードを出し、本文の代わりの文言を出さない")
    func emptyBodyWithAttachment() {
        let row = message(card: json(card()))
        let source = MessageLinks.bodySource(row)
        #expect(!MessageLinks.showsTextBody(row, source: source, hasAttachments: true, hasAppContent: false, hasForwards: false))
        #expect(!MessageLinks.showsTextBody(row, source: source, hasAttachments: false, hasAppContent: false, hasForwards: false))
        if case .cards = source {} else { Issue.record("カードを描くはず") }
        // 本文が空で何もない行は、これまでどおり代わりの文言を出す。
        let plain = message()
        #expect(MessageLinks.showsTextBody(plain, source: .text, hasAttachments: false, hasAppContent: false, hasForwards: false))
        #expect(!MessageLinks.showsTextBody(plain, source: .text, hasAttachments: true, hasAppContent: false, hasForwards: false))
        #expect(!MessageLinks.showsTextBody(plain, source: .text, hasAttachments: false, hasAppContent: true, hasForwards: false))
        #expect(MessageLinks.showsTextBody(message(content: "本文"), source: .text, hasAttachments: true, hasAppContent: true, hasForwards: false))
        // 転送カードを実際に出すときだけ、本文の代わりの文言を隠す。
        #expect(!MessageLinks.showsTextBody(plain, source: .text, hasAttachments: false, hasAppContent: false, hasForwards: true))
        var forwarded = message()
        forwarded.forwarded_message_ids = ["a"]
        #expect(MessageLinks.showsTextBody(forwarded, source: .text, hasAttachments: false, hasAppContent: false, hasForwards: false))
    }

    @Test("フラグのない部品だけの投稿は、読める投稿として扱う")
    func flaglessComponentsAreReadable() {
        var row = message()
        row.components = .object(["components": .array([.object(["type": .number(10), "content": .string("部品")])])])
        #expect(MessageLinks.emptyBodyLabel(row) == "アプリのメッセージ")
    }

    @Test("radioGroup は最初の既定値だけを選び、checkboxGroup は複数を選ぶ")
    @MainActor func defaultSelection() throws {
        func options(_ type: Int) throws -> Component {
            let list: [JSONValue] = ["a", "b", "c"].map { .object(["label": .string($0), "value": .string($0), "default": .bool($0 != "c")]) }
            return try #require(MessageComponents.parse(.object(["flags": .number(32768), "components": .array([
                .object(["type": .number(Double(type)), "options": .array(list)])])]))).components[0]
        }
        let radio = try options(ComponentType.radioGroup), check = try options(ComponentType.checkboxGroup)
        let values = ComponentInteractionModel.initialValues(ComponentDocument(flags: 0, components: [radio, check]))
        #expect(values.isEmpty, "custom_id のない部品は値を持たない")
        var radioWithID = radio, checkWithID = check
        radioWithID.fields["custom_id"] = .string("r")
        checkWithID.fields["custom_id"] = .string("c")
        let withIDs = ComponentInteractionModel.initialValues(ComponentDocument(flags: 0, components: [radioWithID, checkWithID]))
        #expect(withIDs["r"] == .text("a"))
        #expect(withIDs["c"] == .list(["a", "b"]))
    }

    @Test("展開は位置ではなくアプリと URL で見分ける")
    @MainActor func unfurlKeys() {
        let a = AppUnfurl(appID: "x", name: "A", url: "https://a.test"), b = AppUnfurl(appID: "y", name: "B", url: nil)
        let before = MessageAppContentView.keyedUnfurls([a, b]).map(\.key)
        let after = MessageAppContentView.keyedUnfurls([b, a, a]).map(\.key)
        #expect(before[0] == after[1] && before[1] == after[0] && Set(after).count == 3)
    }

    @Test("app_blocks は card と text を読み、操作のブロックは表示だけにする")
    func blocks() {
        let value: JSONValue = .array([
            .object(["type": .string("card"), "card": card()]),
            .object(["type": .string("text"), "text": .string("説明")]),
            .object(["type": .string("button"), "action_id": .string("go"), "label": .string("実行")]),
            .object(["type": .string("input"), "action_id": .string("name"), "label": .string("名前")]),
            .object(["type": .string("select"), "action_id": .string("kind"), "label": .string("種類"), "options": .array([.string("a")])]),
            .object(["type": .string("select"), "action_id": .string("bad"), "label": .string("壊れ"), "options": .array([.number(1)])]),
            .object(["type": .string("text")]),
            .object(["type": .string("unknown")]),
        ])
        let blocks = MessageCards.blocks(value)
        #expect(blocks.count == 5)
        #expect(blocks[1] == .text("説明"))
        #expect(blocks[2] == .button(label: "実行", actionID: "go", value: nil))
        #expect(MessageCards.blocks(.array(Array(repeating: .object(["type": .string("text"), "text": .string("a")]), count: 51))).isEmpty)
        #expect(MessageCards.blocks(.string(json(value))).count == 5)
        #expect(MessageCards.blocks(.object(["blocks": value])).isEmpty)
    }

    @Test("展開とファイルは、読める項目だけを残し、暗号化チャンネルの行には出さない")
    func unfurlsAndFiles() throws {
        var row = message(content: "本文")
        row.app_unfurls = .string(json(.array([
            .object(["app_id": .string("a1"), "name": .string("Tracker"), "url": .string("https://example.test/1"), "card": card()]),
            .object(["app_id": .string("a2"), "name": .string("無カード")]),
            .object(["app_id": .number(1), "name": .string("壊れ"), "card": card()]),
        ])))
        row.app_attachments = .string(json(.array([.object(["id": .string("f1"), "name": .string("a.pdf")]), .object(["id": .string("f2")])])))
        row.app_origin_id = "a1"
        let content = MessageAppContent(row)
        #expect(content.unfurls.map(\.name) == ["Tracker"])
        #expect(content.files == [AppFile(id: "f1", name: "a.pdf")])
        row.epoch = ShapeInteger(1)
        #expect(MessageAppContent(row).isEmpty)
    }

    @Test("Shape の text の列を、展開・添付・アプリの ID として読む")
    func decoding() throws {
        let data = Data(#"""
        {"id":"m","user_id":"u","channel_id":"c","content":"","created_at":"2026-11-29T00:00:00Z",
         "app_unfurls":"[{\"app_id\":\"a1\",\"name\":\"Tracker\"}]","app_attachments":"[{\"id\":\"f1\",\"name\":\"a.pdf\"}]","app_origin_id":"a1"}
        """#.utf8)
        let row = try JSONDecoder().decode(Message.self, from: data)
        #expect(row.app_origin_id == "a1")
        #expect(MessageCards.unfurls(row.app_unfurls).first?.appID == "a1")
        #expect(MessageCards.files(row.app_attachments).first?.name == "a.pdf")
        let encoded = try JSONDecoder().decode(Message.self, from: JSONEncoder().encode(row))
        #expect(encoded.app_origin_id == "a1" && encoded.app_attachments == row.app_attachments)
    }
}
