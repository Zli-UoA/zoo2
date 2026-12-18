import Foundation
import Testing
@testable import Zoo

@Suite("入力欄の即時装飾")
struct ComposerHighlightTests {
    private typealias Style = ComposerHighlight.Style

    /// 装飾した範囲を (文字列, 装飾) の並びで返す。
    private func pieces(_ text: String) -> [(String, Style)] {
        let ns = text as NSString
        return ComposerHighlight.spans(in: text).map { (ns.substring(with: $0.range), $0.style) }
    }
    private func styles(_ text: String, of piece: String) -> Style? {
        pieces(text).first(where: { $0.0 == piece })?.1
    }

    @Test("太字は記号を薄く残し、中身を太字にする")
    func bold() {
        let result = pieces("a **b** c")
        #expect(result.map(\.0) == ["**", "b", "**"])
        #expect(result[0].1 == .marker)
        #expect(result[1].1 == .bold)
        #expect(styles("**A\nB**", of: "A\nB") == .bold)
        #expect(styles("<b>x</b>", of: "x") == .bold)
    }

    @Test("未完成の記法や空白で始まる太字は装飾しない")
    func unclosed() {
        #expect(pieces("** a**").isEmpty)
        #expect(pieces("**b").isEmpty)
        #expect(pieces("[docs](https://)").isEmpty)
        #expect(pieces("`code").isEmpty)
        #expect(pieces("[a](https://x").isEmpty)
        #expect(pieces("```\ncode").isEmpty)
    }

    @Test("閉じ記号のない大量の断片でも長文の走査が二乗にならない")
    func pathologicalInputsStayFast() {
        let inputs = [
            String(repeating: "[", count: 50_000),
            String(repeating: "[a](https://x ", count: 10_000),
            String(repeating: "```x\n", count: 20_000),
            String(repeating: "**a ", count: 20_000),
            String(repeating: "`a ", count: 20_000),
            String(repeating: "`<plain>`\n", count: 20_000) + "</plain>",
            String(repeating: "[a](https://(", count: 10_000),
            String(repeating: "[a](https://x", count: 10_000),
        ]
        for text in inputs {
            let start = Date()
            _ = ComposerHighlight.spans(in: text)
            #expect(Date().timeIntervalSince(start) < 2)
        }
    }

    @Test("範囲はUTF-16オフセットで、絵文字の後ろでもずれない")
    func utf16Offsets() {
        let text = "😀 **a**"
        let spans = ComposerHighlight.spans(in: text)
        #expect(spans.first?.range == NSRange(location: 3, length: 2))
        #expect(spans.dropFirst().first?.range == NSRange(location: 5, length: 1))
    }
}
