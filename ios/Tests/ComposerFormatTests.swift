import Foundation
import Testing
@testable import Zoo

@Suite("入力欄の書式設定")
struct ComposerFormatTests {
    private struct Run {
        let value: String
        let start: Int
        let end: Int
        var selected: String {
            let units = Array(value.utf16)
            return String(decoding: units[start..<end], as: UTF16.self)
        }
    }

    private func run(_ value: String, _ start: Int, _ end: Int, _ format: ComposerFormat) -> Run {
        let result = ComposerFormat.apply(format, to: value, selectionStart: start, selectionEnd: end)
        return Run(value: result.value, start: result.selectionStart, end: result.selectionEnd)
    }

    @Test("選択範囲を囲む")
    func wrapsSelection() {
        #expect(ComposerFormat.apply(.bold, to: "hello world", selectionStart: 6, selectionEnd: 11)
            == .init(value: "hello **world**", selectionStart: 8, selectionEnd: 13))
    }

    @Test("選択がなければ記号の間にキャレットを置く")
    func caretBetweenMarkers() {
        let result = run("ab", 1, 1, .strike)
        #expect(result.value == "a~~~~b")
        #expect(result.start == 3)
        #expect(result.end == 3)
    }

    @Test("各書式が対応するMFMノードとして解析される", arguments: [
        (ComposerFormat.bold, MfmNode.Kind.bold), (.italic, .italic), (.strike, .strike), (.inlineCode, .code),
        (.quote, .quote), (.codeBlock, .codeBlock), (.link, .link),
    ])
    func producesParseableMfm(format: ComposerFormat, kind: MfmNode.Kind) {
        var value = ComposerFormat.apply(format, to: "重要", selectionStart: 0, selectionEnd: 2).value
        if format == .link { value = value.replacingOccurrences(of: "https://)", with: "https://a.b)") }
        #expect(MfmDocument(value).nodes.map(\.kind).contains(kind))
    }

    @Test("絵文字を含む本文でもUTF-16の位置で扱う")
    func handlesSurrogatePairs() {
        let result = run("😀 a", 3, 4, .bold)
        #expect(result.value == "😀 **a**")
        #expect(result.selected == "a")
    }
}
