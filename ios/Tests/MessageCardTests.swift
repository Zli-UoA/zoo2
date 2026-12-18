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
