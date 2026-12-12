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

    @Test("選択に記号が含まれていれば外す")
    func togglesOffInsideSelection() {
        #expect(ComposerFormat.apply(.bold, to: "**x**", selectionStart: 0, selectionEnd: 5)
            == .init(value: "x", selectionStart: 0, selectionEnd: 1))
    }

    @Test("選択の外側に記号があれば外す")
    func togglesOffAroundSelection() {
        #expect(ComposerFormat.apply(.italic, to: "a <i>b</i> c", selectionStart: 5, selectionEnd: 6)
            == .init(value: "a b c", selectionStart: 2, selectionEnd: 3))
    }

    @Test("斜体は日本語にも効くタグ形式を使う")
    func italicUsesTags() {
        #expect(run("重要", 0, 2, .italic).value == "<i>重要</i>")
    }

    @Test("斜体と太字の記号を区別して外す")
    func italicKeepsBoldApart() {
        let result = run("**text**", 2, 6, .italic)
        #expect(result.value == "**<i>text</i>**")
        #expect(result.selected == "text")
        #expect(run(result.value, result.start, result.end, .italic).value == "**text**")
    }

    @Test("取り消し線は1行なら~~、複数行なら<s>")
    func strikeForms() {
        #expect(run("a", 0, 1, .strike).value == "~~a~~")
        #expect(run("A\nB", 0, 3, .strike).value == "<s>A\nB</s>")
    }

    @Test("取り消し線はどちらの形式も外せる")
    func strikeTogglesOff() {
        #expect(run("<s>A\nB</s>", 3, 6, .strike).value == "A\nB")
        #expect(run("~~a~~", 0, 5, .strike).value == "a")
    }

    @Test("インラインコードは空でない行ごとに囲む")
    func inlineCodePerLine() {
        #expect(run("A\n\nB", 0, 4, .inlineCode).value == "`A`\n\n`B`")
    }

    @Test("インラインコードは囲まれた全行を外せる")
    func inlineCodeTogglesOff() {
        #expect(run("`A`\n`B`", 0, 7, .inlineCode).value == "A\nB")
        #expect(run("x `y` z", 3, 4, .inlineCode).value == "x y z")
    }

    @Test("選択した各行を引用にして、もう一度で戻す")
    func quotesEverySelectedLine() {
        let quoted = ComposerFormat.apply(.quote, to: "a\nb\nc", selectionStart: 0, selectionEnd: 3)
        #expect(quoted.value == "> a\n> b\nc")
        let back = ComposerFormat.apply(.quote, to: quoted.value, selectionStart: quoted.selectionStart, selectionEnd: quoted.selectionEnd)
        #expect(back.value == "a\nb\nc")
    }

    @Test("先頭のキャレットは前の行に触れない")
    func quoteAtStart() {
        #expect(run("\na", 0, 0, .quote).value == "> \na")
    }

    @Test("キャレットだけで引用すると記号の直後にキャレットを置く")
    func quoteCaretAfterMarker() {
        let empty = run("", 0, 0, .quote)
        #expect(empty.value == "> ")
        #expect(empty.start == 2)
        #expect(empty.end == 2)
        let mid = run("abc", 1, 1, .quote)
        #expect(mid.value == "> abc")
        #expect(mid.start == 3)
    }

    @Test("改行の直後で終わる選択は次の行を含めない")
    func quoteExcludesNextLine() {
        #expect(run("a\nb", 0, 2, .quote).value == "> a\nb")
    }

    @Test("選択がなければ空のコードを入れてキャレットを間に置く")
    func inlineCodeEmpty() {
        let result = run("ab", 1, 1, .inlineCode)
        #expect(result.value == "a``b")
        #expect(result.start == 2)
        #expect(result.end == 2)
    }

    @Test("空のコードは同じ操作で外せる")
    func inlineCodeEmptyTogglesOff() {
        let made = run("ab", 1, 1, .inlineCode)
        #expect(run(made.value, made.start, made.end, .inlineCode).value == "ab")
    }

    @Test("キャレットだけのコードブロックは元の位置にキャレットを戻す")
    func codeBlockCaretStays() {
        let result = run("abc", 1, 1, .codeBlock)
        #expect(result.value == "```\nabc\n```")
        #expect(result.start == 5)
        #expect(result.end == 5)
    }

    @Test("末尾に空行を含む選択でもフェンスを外せる")
    func codeBlockTrailingBlankLine() {
        let made = run("a\n\nz", 0, 3, .codeBlock)
        #expect(run(made.value, made.start, made.end, .codeBlock).value == "a\n\nz")
    }

    @Test("コードブロックは選択行の全体を囲み、改行を足さない")
    func codeBlockWrapsWholeLine() {
        let result = run("a b c", 2, 3, .codeBlock)
        #expect(result.value == "```\na b c\n```")
        #expect(result.selected == "a b c")
    }

    @Test("行の途中で作ったコードブロックは余分な改行を残さず戻る")
    func codeBlockRoundTrip() {
        let made = run("abc", 1, 2, .codeBlock)
        #expect(run(made.value, made.start, made.end, .codeBlock).value == "abc")
        let inText = run("x\nabc\ny", 3, 4, .codeBlock)
        #expect(inText.value == "x\n```\nabc\n```\ny")
        #expect(run(inText.value, inText.start, inText.end, .codeBlock).value == "x\nabc\ny")
    }

    @Test("コードブロックはフェンスを含む選択でも含まない選択でも外せる")
    func codeBlockTogglesOff() {
        let made = run("a", 0, 1, .codeBlock)
        #expect(made.value == "```\na\n```")
        #expect(run(made.value, made.start, made.end, .codeBlock).value == "a")
        #expect(run(made.value, 0, made.value.utf16.count, .codeBlock).value == "a")
    }

    @Test("括弧を含むURLのリンクもラベルに戻せる")
    func linkWithParentheses() {
        let value = "[資料](https://example.test/a(b))"
        #expect(run(value, 1, 3, .link).value == "資料")
        #expect(run(value, 0, value.utf16.count, .link).value == "資料")
    }

    @Test("キャレットだけのコードブロックを外してもキャレットは元の位置")
    func codeBlockCaretToggleOff() {
        let made = run("abc", 1, 1, .codeBlock)
        let back = run(made.value, made.start, made.end, .codeBlock)
        #expect(back.value == "abc")
        #expect(back.start == 1)
        #expect(back.end == 1)
    }

    @Test("複数行コードブロックの内側のキャレットでも外せる")
    func codeBlockUnwrapsEnclosing() {
        let made = run("a\nb", 0, 3, .codeBlock)
        #expect(made.value == "```\na\nb\n```")
        let back = run(made.value, 5, 5, .codeBlock)
        #expect(back.value == "a\nb")
        #expect(back.start == 1)
    }

    @Test("別のコードブロックのフェンスは外さない")
    func codeBlockKeepsOtherBlocks() {
        let value = "```js\nx\n```\nA\nB\n```\ny\n```"
        // 説明文 "A" の行で押すと、その行だけを新しいブロックで囲む。
        let caret = Array("```js\nx\n```\n".utf16).count
        let result = run(value, caret, caret, .codeBlock)
        #expect(result.value == "```js\nx\n```\n```\nA\n```\nB\n```\ny\n```")
    }

    @Test("説明文が1行でも前後のブロックのフェンスは外さない")
    func codeBlockKeepsNeighborsWithSingleLine() {
        let value = "```js\nx\n```\nA\n```\ny\n```"
        let caret = Array("```js\nx\n```\n".utf16).count
        #expect(run(value, caret, caret, .codeBlock).value == "```js\nx\n```\n```\nA\n```\n```\ny\n```")
    }

    @Test("説明文と前後のフェンスを選んでも別々のブロックを結合しない")
    func codeBlockKeepsSeparateBlocksOnFenceSelection() {
        let value = "```\nx\n```\nA\n```\ny\n```"
        // 最初のブロックの終了フェンスから、次のブロックの開始フェンスまでを選ぶ。
        let start = Array("```\nx\n".utf16).count
        let end = Array("```\nx\n```\nA\n```".utf16).count
        let result = run(value, start, end, .codeBlock)
        #expect(result.value.contains("```\nx\n```\n"))
        #expect(result.value.components(separatedBy: "```").count - 1 > 4)
    }

    @Test("選択なしのリンクは表示名が空にならないようURLの雛形だけを入れる")
    func linkWithoutSelection() {
        let result = run("ab", 1, 1, .link)
        // 後ろの文字がURLに取り込まれないよう、雛形の外に空白を入れる。
        #expect(result.value == "ahttps:// b")
        #expect(result.selected == "https://")
        #expect(run("ab", 2, 2, .link).value == "abhttps://")
    }

    @Test("直前に入れた雛形は、続けて押すと元の本文に戻る")
    func linkPlaceholderTogglesOff() {
        for text in ["", "ab", "a b", "ab "] {
            let caret = text.isEmpty ? 0 : 1
            let made = ComposerFormat.apply(.link, to: text, selectionStart: caret, selectionEnd: caret)
            #expect(made.insertedPlaceholder)
            let back = ComposerFormat.apply(.link, to: made.value, selectionStart: made.selectionStart, selectionEnd: made.selectionEnd,
                                            placeholder: .init(separator: made.addedSeparator))
            #expect(back.value == text)
            #expect(back.selectionStart == caret)
        }
    }

    @Test("既存の https:// を選んだだけでは消さず、リンクの表示名なら戻す")
    func linkKeepsSelectedUrlText() {
        // 直前の操作でない（雛形の状態がない）ときは消さずにリンクにする。
        #expect(run("https://", 0, 8, .link).value == "[https://](https://)")
        #expect(run("[https://](https://example.test)", 1, 9, .link).value == "https://")
    }

    @Test("リンクを作った直後に同じ操作でラベルへ戻す")
    func linkRoundTrip() {
        let made = run("docs", 0, 4, .link)
        #expect(made.selected == "https://")
        let back = run(made.value, made.start, made.end, .link)
        #expect(back.value == "docs")
        #expect(back.selected == "docs")
    }

    @Test("リンクのURL部分を選択する")
    func selectsLinkPlaceholder() {
        let result = run("see docs", 4, 8, .link)
        #expect(result.value == "see [docs](https://)")
        #expect(result.selected == "https://")
    }

    @Test("ラベルだけ、またはリンク全体を選ぶとリンクを外す")
    func linkTogglesOff() {
        #expect(run("[docs](https://a.b)", 1, 5, .link).value == "docs")
        #expect(run("[docs](https://a.b)", 0, 19, .link).value == "docs")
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

    @Test("複数行でも書式として解析される", arguments: [
        (ComposerFormat.bold, MfmNode.Kind.bold), (.italic, .italic), (.strike, .strike), (.inlineCode, .code), (.quote, .quote),
    ])
    func multilineParses(format: ComposerFormat, kind: MfmNode.Kind) {
        let value = ComposerFormat.apply(format, to: "A\nB", selectionStart: 0, selectionEnd: 3).value
        #expect(MfmDocument(value).nodes.map(\.kind).contains(kind))
    }

    @Test("絵文字を含む本文でもUTF-16の位置で扱う")
    func handlesSurrogatePairs() {
        let result = run("😀 a", 3, 4, .bold)
        #expect(result.value == "😀 **a**")
        #expect(result.selected == "a")
    }

    @Test("表示名に [ や ] を含むリンクも、全体選択・URLだけの選択のどちらでも元に戻せる")
    func linkLabelWithBracketsRoundTrips() {
        let whole = "[a] b](https://example.com)"
        let unlinked = run(whole, 0, whole.utf16.count, .link)
        #expect(unlinked.value == "a] b")

        let created = run("記号 [ の説明", 0, 8, .link)
        #expect(created.value == "[記号 [ の説明](https://)")
        let restored = run(created.value, created.start, created.end, .link)
        #expect(restored.value == "記号 [ の説明")
        #expect(restored.selected == "記号 [ の説明")

        // 直前のリンクがあっても、その `](` より後ろの `[` から表示名とする。
        let before = "[x](https://a.example) [b [ c](https://)"
        let url = (before as NSString).range(of: "https://", options: .backwards)
        #expect(run(before, url.location, url.location + url.length, .link).value == "[x](https://a.example) b [ c")
    }

    @Test("コードブロックの解除は、末尾の改行を含む選択でも本文長を超えない")
    func unwrapKeepsSelectionInBounds() {
        let result = run("```\na\n```", 4, 6, .codeBlock)
        #expect(result.value == "a")
        #expect(result.end <= result.value.utf16.count)
    }

    @Test("リンクの解除は、手前の MFM 関数や [ を壊さず、空の表示名も外せる")
    func unlinkKeepsSurroundings() {
        // 作成直後は、作ったときに挿入した位置を使って元に戻す。
        for original in ["$[tada 注目] 資料", "[note] text"] {
            let target = (original as NSString).range(of: original.hasPrefix("$") ? "資料" : "text")
            let created = ComposerFormat.apply(.link, to: original, selectionStart: target.location, selectionEnd: target.location + target.length)
            #expect(created.createdLinkOpen == target.location)
            let restored = ComposerFormat.apply(.link, to: created.value, selectionStart: created.selectionStart, selectionEnd: created.selectionEnd,
                                                placeholder: .init(separator: false, linkOpen: created.createdLinkOpen))
            #expect(restored.value == original)
        }
        // 状態がなくても、関数の後のリンクは正しい開始位置を見つける。
        let pasted = "$[tada 注目] [資料](https://)"
        let url = (pasted as NSString).range(of: "https://")
        #expect(run(pasted, url.location, url.location + url.length, .link).value == "$[tada 注目] 資料")
        // 表示名が空のリンク。
        let empty = "[](https://)"
        #expect(run(empty, 3, 11, .link).value == "")
    }

    @Test("複数行のリンクも作成直後に戻せ、$[100](…) は関数と見なさずに解除できる")
    func unlinkMultilineAndDollar() {
        let original = "一行目\n二行目"
        let created = ComposerFormat.apply(.link, to: original, selectionStart: 0, selectionEnd: original.utf16.count)
        let restored = ComposerFormat.apply(.link, to: created.value, selectionStart: created.selectionStart, selectionEnd: created.selectionEnd,
                                            placeholder: .init(separator: false, linkOpen: created.createdLinkOpen))
        #expect(restored.value == original)

        let pasted = "$[100](https://example.com)"
        let url = (pasted as NSString).range(of: "https://example.com")
        #expect(run(pasted, url.location, url.location + url.length, .link).value == "$100")
    }

    @Test("$[a](…) は関数でないリンクとして解除でき、無効なURLが続く大量の [ でも遅くならない")
    func unlinkDollarAndStaysFast() {
        let dollar = "$[a](https://x)"
        let url = (dollar as NSString).range(of: "https://x")
        #expect(run(dollar, url.location, url.location + url.length, .link).value == "$a")

        let dotted = "$[No. 1](https://example.com)"
        let dottedURL = (dotted as NSString).range(of: "https://example.com")
        #expect(run(dotted, dottedURL.location, dottedURL.location + dottedURL.length, .link).value == "$No. 1")

        let text = String(repeating: "[", count: 20_000) + "](https://" + String(repeating: "a", count: 20_000) + "[z](https://x)"
        let target = (text as NSString).range(of: "https://x)", options: .backwards)
        let begin = Date()
        _ = run(text, target.location, target.location + 9, .link)
        #expect(Date().timeIntervalSince(begin) < 2)
    }

    @Test("未完了の括弧が続く大量のリンク断片でも、リンク解除は二乗にならない")
    func unlinkStaysLinearOnUnbalancedParens() {
        let text = String(repeating: "[a](https://(", count: 4_000) + "[z](https://x)"
        let target = (text as NSString).range(of: "https://x)", options: .backwards)
        let begin = Date()
        _ = run(text, target.location, target.location + 9, .link)
        #expect(Date().timeIntervalSince(begin) < 2)
    }

    @Test("未完了の括弧が続く断片の後ろのリンクも、走査を打ち切らず解除できる")
    func unlinkAfterUnbalancedFragments() {
        let prefix = String(repeating: "[a](https://(", count: 2_000)
        let text = prefix + "[z](https://x)"
        let target = (text as NSString).range(of: "https://x)", options: .backwards)
        let begin = Date()
        let result = run(text, target.location, target.location + 9, .link)
        #expect(Date().timeIntervalSince(begin) < 2)
        #expect(result.value == prefix + "z")
    }

    @Test("URL を編集した複数行のリンクも、状態なしで解除できる")
    func unlinkMultilineWithoutState() {
        let text = "[a\nb](https://x)"
        let url = (text as NSString).range(of: "https://x")
        #expect(run(text, url.location, url.location + url.length, .link).value == "a\nb")
    }

    @Test("前の行のコード内の [ を壊さず、空行をまたぐ表示名も解除できる")
    func unlinkSkipsCodeAndCrossesBlankLines() {
        let code = "`items[0]`\n[資料](https://x)"
        let url = (code as NSString).range(of: "https://x")
        #expect(run(code, url.location, url.location + url.length, .link).value == "`items[0]`\n資料")

        let blank = "[前半\n\n後半](https://x)"
        let blankURL = (blank as NSString).range(of: "https://x")
        #expect(run(blank, blankURL.location, blankURL.location + blankURL.length, .link).value == "前半\n\n後半")

        let mixed = "[前半\n> 後半](https://x)"
        let mixedURL = (mixed as NSString).range(of: "https://x")
        #expect(run(mixed, mixedURL.location, mixedURL.location + mixedURL.length, .link).value == "前半\n> 後半")
    }

    @Test("数式や見出しの [ は解除の開始位置にしない")
    func unlinkSkipsMathAndHeading() {
        let math = "\\[x\\]\n\n[資料](https://x)"
        let mathURL = (math as NSString).range(of: "https://x")
        #expect(run(math, mathURL.location, mathURL.location + mathURL.length, .link).value == "\\[x\\]\n\n資料")

        let heading = "# [告知]\n> [資料](https://x)"
        let headingURL = (heading as NSString).range(of: "https://x")
        #expect(run(heading, headingURL.location, headingURL.location + headingURL.length, .link).value == "# [告知]\n> 資料")

        let plain = "<plain>[x</plain>\n[資料](https://x)"
        let plainURL = (plain as NSString).range(of: "https://x")
        #expect(run(plain, plainURL.location, plainURL.location + plainURL.length, .link).value == "<plain>[x</plain>\n資料")
    }

    @Test("引用末尾のバックスラッシュ、全角空白の通常行、末尾に空白のあるフェンスでも解除の開始位置を誤らない")
    func unlinkEdgeCases() {
        let quote = "> [告知]\\\n[資料](https://x)"
        let quoteURL = (quote as NSString).range(of: "https://x")
        #expect(run(quote, quoteURL.location, quoteURL.location + quoteURL.length, .link).value == "> [告知]\\\n資料")

        let wide = "# \u{3000}[前半\n後半](https://x)"
        let wideURL = (wide as NSString).range(of: "https://x")
        #expect(run(wide, wideURL.location, wideURL.location + wideURL.length, .link).value == "# \u{3000}前半\n後半")

        let fence = "```\n[note]\n``` \n[docs](https://x)"
        let fenceURL = (fence as NSString).range(of: "https://x")
        #expect(run(fence, fenceURL.location, fenceURL.location + fenceURL.length, .link).value == "```\n[note]\n``` \ndocs")
    }

    @Test("引用内のフェンスは引用の外のリンクの解除を妨げず、引用が長くても線形")
    func unlinkIgnoresFenceInsideQuote() {
        let text = "> ```\n[資料](https://x)\n```\n例\n```"
        let url = (text as NSString).range(of: "https://x")
        #expect(run(text, url.location, url.location + url.length, .link).value == "> ```\n資料\n```\n例\n```")

        let quote = String(repeating: "> [資料](https://x)\n", count: 3_000) + "[末尾](https://y)"
        let target = (quote as NSString).range(of: "https://y")
        let begin = Date()
        let result = run(quote, target.location, target.location + target.length, .link)
        #expect(Date().timeIntervalSince(begin) < 2)
        #expect(result.value.hasSuffix("\n末尾"))
    }

    @Test("引用内でエスケープした [ は、引用の外で閉じる数式と見なさず、解除で消さない")
    func unlinkKeepsEscapedBracketInQuote() {
        let text = "> \\[注記] [資料](https://x)\n\\]"
        let url = (text as NSString).range(of: "https://x")
        #expect(run(text, url.location, url.location + url.length, .link).value == "> \\[注記] 資料\n\\]")
    }

    @Test("引用内に \\[ が多くても、解除は数式の閉じ記号を繰り返し探さない")
    func unlinkWithManyEscapedBracketsInQuote() {
        let text = String(repeating: "> \\[x\n", count: 5_000) + "[資料](https://x)\n\\]"
        let url = (text as NSString).range(of: "https://x")
        let begin = Date()
        let result = run(text, url.location, url.location + url.length, .link)
        #expect(Date().timeIntervalSince(begin) < 2)
        #expect(result.value.contains("\n資料\n"))
    }
}
