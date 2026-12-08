import Foundation
import Testing
@testable import Zoo

@Suite("入力欄の書式設定")
struct ComposerFormatTests {
    private func slice(_ result: ComposerFormat.Result) -> String {
        let units = Array(result.value.utf16)
        return String(decoding: units[result.selectionStart..<result.selectionEnd], as: UTF16.self)
    }

    @Test("選択範囲を囲む")
    func wrapsSelection() {
        #expect(ComposerFormat.apply(.bold, to: "hello world", selectionStart: 6, selectionEnd: 11)
            == .init(value: "hello **world**", selectionStart: 8, selectionEnd: 13))
    }

    @Test("選択がなければ記号の間にキャレットを置く")
    func caretBetweenMarkers() {
        let result = ComposerFormat.apply(.strike, to: "ab", selectionStart: 1, selectionEnd: 1)
        #expect(result.value == "a~~~~b")
        #expect(result.selectionStart == 3)
        #expect(result.selectionEnd == 3)
    }

    @Test("選択に記号が含まれていれば外す")
    func togglesOffInsideSelection() {
        #expect(ComposerFormat.apply(.bold, to: "**x**", selectionStart: 0, selectionEnd: 5)
            == .init(value: "x", selectionStart: 0, selectionEnd: 1))
    }

    @Test("選択の外側に記号があれば外す")
    func togglesOffAroundSelection() {
        #expect(ComposerFormat.apply(.italic, to: "a *b* c", selectionStart: 3, selectionEnd: 4)
            == .init(value: "a b c", selectionStart: 2, selectionEnd: 3))
    }

    @Test("選択した各行を引用にして、もう一度で戻す")
    func quotesEverySelectedLine() {
        let quoted = ComposerFormat.apply(.quote, to: "a\nb\nc", selectionStart: 0, selectionEnd: 3)
        #expect(quoted.value == "> a\n> b\nc")
        let back = ComposerFormat.apply(.quote, to: quoted.value, selectionStart: quoted.selectionStart, selectionEnd: quoted.selectionEnd)
        #expect(back.value == "a\nb\nc")
    }

    @Test("コードブロックを独立した行にする")
    func codeBlockOnOwnLines() {
        let result = ComposerFormat.apply(.codeBlock, to: "x y z", selectionStart: 2, selectionEnd: 3)
        #expect(result.value == "x \n```\ny\n```\n z")
        #expect(slice(result) == "y")
    }

    @Test("リンクのURL部分を選択する")
    func selectsLinkPlaceholder() {
        let result = ComposerFormat.apply(.link, to: "see docs", selectionStart: 4, selectionEnd: 8)
        #expect(result.value == "see [docs](https://)")
        #expect(slice(result) == "https://")
    }

    @Test("各書式が対応するMFMノードとして解析される", arguments: [
        (ComposerFormat.bold, MfmNode.Kind.bold), (.italic, .italic), (.strike, .strike), (.inlineCode, .code),
        (.quote, .quote), (.codeBlock, .codeBlock), (.link, .link),
    ])
    func producesParseableMfm(format: ComposerFormat, kind: MfmNode.Kind) {
        var value = ComposerFormat.apply(format, to: "text", selectionStart: 0, selectionEnd: 4).value
        if format == .link { value = value.replacingOccurrences(of: "https://)", with: "https://a.b)") }
        #expect(MfmDocument(value).nodes.map(\.kind).contains(kind))
    }

    @Test("絵文字を含む本文でもUTF-16の位置で扱う")
    func handlesSurrogatePairs() {
        let result = ComposerFormat.apply(.bold, to: "😀 a", selectionStart: 3, selectionEnd: 4)
        #expect(result.value == "😀 **a**")
        #expect(slice(result) == "a")
    }
}
