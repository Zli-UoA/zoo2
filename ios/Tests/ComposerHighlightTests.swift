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
    }

    @Test("閉じていない記号は装飾しない")
    func unclosed() {
        #expect(pieces("**b").isEmpty)
        #expect(pieces("`code").isEmpty)
        #expect(pieces("[a](https://x").isEmpty)
        #expect(pieces("```\ncode").isEmpty)
    }

    @Test("斜体は <i> と、ASCIIの英数字・空白だけの *x* を解釈する")
    func italic() {
        #expect(styles("<i>重要</i>", of: "重要") == .italic)
        #expect(styles("a *b c* d", of: "b c") == .italic)
        // 日本語は MFM が *x* として解釈しないので装飾しない。
        #expect(pieces("*重要*").isEmpty)
    }

    @Test("** を斜体と取り違えない")
    func boldIsNotItalic() {
        #expect(styles("**ab**", of: "ab") == .bold)
    }

    @Test("取り消し線は ~~ が1行内、<s> が複数行")
    func strike() {
        #expect(styles("~~a~~", of: "a") == .strike)
        #expect(pieces("~~a\nb~~").isEmpty)
        #expect(styles("<s>a\nb</s>", of: "a\nb") == .strike)
    }

    @Test("インラインコードは1行内で、中身をほかの書式として解釈しない")
    func inlineCode() {
        #expect(styles("`x`", of: "x") == .code)
        #expect(pieces("`a\nb`").isEmpty)
        #expect(styles("`**x**`", of: "**x**") == .code)
    }

    @Test("コードブロックは閉じたフェンスの間だけ、改行を含めて塗る")
    func codeBlock() {
        let result = pieces("```js\n**x**\n```")
        #expect(result.map(\.0) == ["```js", "\n**x**\n", "```"])
        #expect(result[0].1 == [.marker, .codeBlock])
        #expect(result[1].1 == .codeBlock)
        #expect(result[2].1 == [.marker, .codeBlock])
    }

    @Test("閉じフェンスの行末の空白は許す")
    func codeBlockTrailingSpace() {
        #expect(pieces("```\na\n``` ").count == 3)
    }

    @Test("Web版の判定に合わせる")
    func matchesWeb() {
        // ** の直後が空白なら太字ではない。
        #expect(pieces("** a**").isEmpty)
        // URL が空のリンクは、入力途中でまだリンクではない。
        #expect(pieces("[docs](https://)").isEmpty)
        // * の中身にはタブや全角空白も使える。
        #expect(styles("*a\tb*", of: "a\tb") == .italic)
    }

    @Test("引用は行頭の > だけ")
    func quote() {
        let result = pieces("> a\nb > c")
        #expect(result.map(\.0) == ["> ", "a"])
        #expect(result[0].1 == [.marker, .quote])
        #expect(result[1].1 == .quote)
    }

    @Test("リンクはラベルをリンク色にし、URLは http(s) だけ")
    func link() {
        let result = pieces("[docs](https://a.b/c(d))")
        #expect(result.map(\.0) == ["[", "docs", "](https://a.b/c(d))"])
        #expect(result[1].1 == .link)
        #expect(pieces("[docs](ftp://a.b)").isEmpty)
        #expect(pieces("[docs](https://a b)").isEmpty)
    }

    @Test("リンクの表示名に [ や ] があっても、最初の [ から最初の ]( までを表示名にする")
    func linkLabelWithBrackets() {
        #expect(styles("[記号 [ の説明](https://example.com)", of: "記号 [ の説明") == .link)
        #expect(styles("[a] b](https://example.com)", of: "a] b") == .link)
        #expect(pieces("[[[[[[ a ](x").isEmpty)
    }

    @Test("MFM関数の [ をリンクの開始にしない")
    func linkAfterFunction() {
        #expect(styles("$[tada 注目] [資料](https://example.com)", of: "資料") == .link)
        #expect(styles("$[tada 注目] [資料](https://example.com)", of: "tada 注目] [資料") == nil)
        #expect(styles("$[No. 1](https://example.com)", of: "No. 1") == .link)
    }

    @Test("リンクの表示名は、インラインコードや改行をまたいでも装飾する")
    func linkLabelAcrossCodeAndNewline() {
        let withCode = pieces("[a `b` c](https://example.com)")
        #expect(withCode.contains { $0.0 == "a " && $0.1 == .link })
        #expect(withCode.contains { $0.0 == " c" && $0.1 == .link })
        #expect(withCode.contains { $0.0 == "b" && $0.1.contains(.code) })
        #expect(styles("[一行目\n二行目](https://example.com)", of: "一行目\n二行目") == .link)
    }

    @Test("無効なURLの断片が多くても、後ろの正常なリンクを装飾する")
    func linkAfterManyBrokenFragments() {
        let text = String(repeating: "[a](https://(", count: 200) + "\n[z](https://x)"
        #expect(pieces(text).contains { $0.0 == "z" && $0.1 == .link })
    }

    @Test("引用とそれ以外は独立した本文で、表示名は引用をまたがない")
    func linkLabelDoesNotCrossQuote() {
        let text = "> [メモ]\n[資料](https://x)"
        #expect(styles(text, of: "資料") == .link)
        #expect(!pieces(text).contains { $0.0.contains("メモ") && $0.1 == .link })
    }

    @Test("通常の行から始めた表示名は、空行や引用の行も越えてリンクにする")
    func linkLabelCrossesBlankAndQuoteFromPlainLine() {
        #expect(pieces("[前半\n\n後半](https://x)").contains { $0.0 == "前半\n\n後半" && $0.1 == .link })
        #expect(pieces("[前半\n> 後半](https://x)").contains { $0.0.hasPrefix("前半") && $0.1.contains(.link) })
    }

    @Test("見出しや数式の [ は、次の行のリンクの表示名に取り込まない")
    func linkLabelStopsAtHeadingAndMath() {
        let heading = "# [告知]\n> [資料](https://x)"
        #expect(styles(heading, of: "資料")?.contains(.link) == true)
        #expect(!pieces(heading).contains { $0.0.contains("告知") && $0.1.contains(.link) })
        let math = "\\[x\\]\n\n[資料](https://x)"
        #expect(styles(math, of: "資料") == .link)
        #expect(pieces("[a\n> b](https://x)").contains { $0.0.hasPrefix("a") && $0.1.contains(.link) })
    }

    @Test("引用末尾のバックスラッシュは境界を越えず、全角空白の通常行は見出しではない")
    func linkLabelEdgeCases() {
        let quote = "> [告知]\\\n[資料](https://x)"
        #expect(styles(quote, of: "資料") == .link)
        #expect(!pieces(quote).contains { $0.0.contains("告知") && $0.1.contains(.link) })
        #expect(pieces("# \u{3000}[前半\n後半](https://x)").contains { $0.0 == "前半\n後半" && $0.1.contains(.link) })
    }

    @Test("リンクを多数含む長い引用でも装飾は線形で、引用内のリンクは装飾する")
    func longQuoteWithManyLinks() {
        let text = String(repeating: "> [資料](https://x)\n", count: 5_000)
        let start = Date()
        let result = pieces(text)
        #expect(Date().timeIntervalSince(start) < 2)
        #expect(result.contains { $0.0 == "資料" && $0.1.contains(.link) })
    }

    @Test("引用内でエスケープした [ は、引用の外で閉じる数式と見なさない")
    func escapedBracketInQuote() {
        let text = "> \\[注記] [資料](https://x)\n\\]"
        #expect(pieces(text).contains { $0.0 == "資料" && $0.1.contains(.link) })
    }

    @Test("引用内に \\[ が多くても、数式の閉じ記号を繰り返し探さない")
    func manyEscapedBracketsInQuote() {
        let text = String(repeating: "> \\[x\n", count: 5_000) + "\\]"
        let start = Date()
        _ = ComposerHighlight.spans(in: text)
        #expect(Date().timeIntervalSince(start) < 2)
    }

    @Test("先読みで探索位置が戻っても、引用内のリンクを数式の外として装飾する")
    func mathCloserAfterLookahead() {
        let text = "[メモ] \\(a\\)\n> \\( [資料](https://x)\n\\) [下書き]("
        #expect(pieces(text).contains { $0.0 == "資料" && $0.1.contains(.link) })
    }

    @Test("太字は改行をまたげる")
    func multilineBold() {
        #expect(styles("**A\nB**", of: "A\nB") == .bold)
    }

    @Test("コードの中の記号は読み飛ばし、外側の書式は続ける")
    func formatAroundCode() {
        let text = "**変更は `main` にあります**"
        #expect(styles(text, of: "変更は ") == .bold)
        #expect(styles(text, of: "main") == .code)
        #expect(styles(text, of: " にあります") == .bold)
    }

    @Test("空白なしの引用も装飾する")
    func quoteWithoutSpace() {
        let result = pieces(">引用")
        #expect(result.map(\.0) == [">", "引用"])
        #expect(result[0].1 == [.marker, .quote])
    }

    @Test("閉じ記号のない大量のタグでも走査量が増えすぎない")
    func unclosedTagsStayLinear() {
        let text = String(repeating: "<i>a ", count: 20_000)
        let start = Date()
        #expect(ComposerHighlight.spans(in: text).isEmpty)
        #expect(Date().timeIntervalSince(start) < 2)
    }

    @Test("閉じていない <plain> が大量にあっても走査量が増えすぎない")
    func unclosedPlainStaysLinear() {
        let text = String(repeating: "<plain>a ", count: 20_000)
        let start = Date()
        #expect(ComposerHighlight.spans(in: text).isEmpty)
        #expect(Date().timeIntervalSince(start) < 2)
    }

    @Test("閉じた <plain> は記号ごと装飾せず、閉じていないものは通常どおり装飾する")
    func plainTag() {
        #expect(pieces("<plain>**x** `y`</plain>").isEmpty)
        #expect(styles("<plain>**x**", of: "x") == .bold)
        // plain の外側の書式は続く。
        #expect(styles("**a <plain>b</plain> c**", of: "a ") == .bold)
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

    @Test("<b> も太字として装飾する")
    func tagBold() {
        #expect(styles("<b>x</b>", of: "x") == .bold)
    }

    @Test("先に始まる方が後の方を飲み込む（plain とコードブロック）")
    func plainAndFenceOrder() {
        // plain の中の引用とフェンスは装飾しない。
        #expect(pieces("<plain>\n> a\n```\nb\n```\n</plain>").isEmpty)
        // フェンスの中の <plain> はただの文字で、コードブロックとして塗られる。
        let result = pieces("```\n<plain>x</plain>\n```")
        #expect(result.map(\.0) == ["```", "\n<plain>x</plain>\n", "```"])
        // 閉じていない plain は、その後ろのコードブロックを妨げない。
        #expect(pieces("<plain>\n```\nb\n```").count == 3)
    }

    @Test("インラインコード内で始まる <plain> はコード優先")
    func inlineCodeBeatsPlain() {
        let text = "`<plain>` の閉じタグ\n```\n</plain>\n```"
        let result = pieces(text)
        // インラインコードとして装飾され、後続のコードブロックも塗られる。
        #expect(result.contains { $0.0 == "<plain>" && $0.1 == .code })
        #expect(result.contains { $0.1 == .codeBlock })
    }

    @Test("URL の長さに上限はなく、2000文字を超えてもリンクにする")
    func longUrl() {
        let text = "[docs](https://" + String(repeating: "a", count: 3000) + ")"
        #expect(styles(text, of: "docs") == .link)
    }

    @Test("書式は入れ子にできる")
    func nested() {
        #expect(styles("**<i>x</i>**", of: "x") == [.bold, .italic])
    }

    @Test("MFM固有の記法と <plain> は装飾しない")
    func mfmSyntax() {
        #expect(pieces("$[spin **x**]").map(\.0).contains("x"))
        #expect(pieces("@user #tag :emoji: <center>a</center>").isEmpty)
        #expect(pieces("<plain>**x**</plain>").isEmpty)
    }

    @Test("範囲はUTF-16オフセットで、絵文字の後ろでもずれない")
    func utf16Offsets() {
        let text = "😀 **a**"
        let spans = ComposerHighlight.spans(in: text)
        #expect(spans.first?.range == NSRange(location: 3, length: 2))
        #expect(spans.dropFirst().first?.range == NSRange(location: 5, length: 1))
    }

    @Test("空文字列では何も返さない")
    func empty() {
        #expect(ComposerHighlight.spans(in: "").isEmpty)
    }
}
