import Foundation

/// 入力欄の書式ツールバーが挿入するMFM記法。Web版 `composerFormat.ts` と同じ規則で、位置はUTF-16オフセットで扱う。
/// 斜体は `*x*` が日本語に効かず太字の `**` と区別できないため `<i>`、複数行の取り消し線は `<s>` を使う。
enum ComposerFormat: CaseIterable, Sendable {
    case bold, italic, strike, link, quote, inlineCode, codeBlock

    struct Result: Equatable {
        var value: String
        var selectionStart: Int
        var selectionEnd: Int
        /// 選択なしのリンクで `https://` の雛形だけを入れたか。続けて押したときの取り消しに使う。
        var insertedPlaceholder = false
        /// 雛形の後ろに区切りの空白を足したか。
        var addedSeparator = false
        /// 選択したテキストからリンクを作ったとき、挿入した `[` の位置。続けて URL だけを選んで押したときに、元の本文へ戻すのに使う。
        var createdLinkOpen: Int?
    }

    /// 直前の操作で入れた雛形の状態。これを渡したときだけ、雛形を選んだまま押すと雛形を取り除く。
    struct Placeholder: Equatable, Sendable {
        let separator: Bool
        /// 直前に作ったリンクの `[` の位置（雛形ではなくリンクの状態のとき）。
        var linkOpen: Int?
    }

    private typealias Pair = (open: String, close: String)

    /// 外せる記号の組と、付けるときの組。
    private var wrapper: (apply: (Bool) -> Pair, pairs: [Pair])? {
        switch self {
        case .bold: return ({ _ in ("**", "**") }, [("**", "**")])
        case .italic: return ({ _ in ("<i>", "</i>") }, [("<i>", "</i>")])
        case .strike: return ({ $0 ? ("<s>", "</s>") : ("~~", "~~") }, [("~~", "~~"), ("<s>", "</s>")])
        default: return nil
        }
    }

    /// 選択範囲に書式を適用する。すべての書式は、すでに付いていれば外す。
    static func apply(_ format: ComposerFormat, to value: String, selectionStart: Int, selectionEnd: Int,
                      placeholder: Placeholder? = nil) -> Result {
        let text = Text(value)
        let start = max(0, min(selectionStart, selectionEnd, text.length))
        let end = min(text.length, max(selectionStart, selectionEnd))
        switch format {
        case .quote: return quote(text, start, end)
        case .codeBlock: return codeBlock(text, start, end)
        case .link: return link(text, start, end, placeholder)
        case .inlineCode: return inlineCode(text, start, end)
        default: return wrap(text, start, end, format.wrapper!)
        }
    }

    /// UTF-16単位で切り出し・置換する文字列。
    private struct Text {
        let ns: NSString
        init(_ value: String) { ns = value as NSString }
        var length: Int { ns.length }
        var value: String { ns as String }
        func slice(_ from: Int, _ to: Int) -> String { ns.substring(with: NSRange(location: from, length: max(0, to - from))) }
        func slice(from: Int) -> String { slice(from, length) }
        func replacing(_ from: Int, _ to: Int, with text: String) -> String {
            ns.replacingCharacters(in: NSRange(location: from, length: to - from), with: text)
        }
        func char(at index: Int) -> UniChar { ns.character(at: index) }
        func indexOfNewline(from: Int) -> Int? {
            guard from <= length else { return nil }
            let range = ns.range(of: "\n", options: [], range: NSRange(location: from, length: length - from))
            return range.location == NSNotFound ? nil : range.location
        }
    }

    private static let newline = UniChar(UInt8(ascii: "\n"))
    private static func count(_ text: String) -> Int { text.utf16.count }

    /// 選択内、またはすぐ外側にある記号の組を外す。
    private static func unwrap(_ text: Text, _ start: Int, _ end: Int, _ pairs: [Pair]) -> Result? {
        let selected = text.slice(start, end)
        for (open, close) in pairs {
            let o = count(open), c = count(close)
            if count(selected) >= o + c, selected.hasPrefix(open), selected.hasSuffix(close) {
                let inner = (selected as NSString).substring(with: NSRange(location: o, length: count(selected) - o - c))
                return Result(value: text.replacing(start, end, with: inner), selectionStart: start, selectionEnd: start + count(inner))
            }
            if start >= o, text.slice(start - o, start) == open, end + c <= text.length, text.slice(end, end + c) == close {
                return Result(value: text.replacing(start - o, end + c, with: selected),
                              selectionStart: start - o, selectionEnd: end - o)
            }
        }
        return nil
    }

    private static func wrap(_ text: Text, _ start: Int, _ end: Int, _ wrapper: (apply: (Bool) -> Pair, pairs: [Pair])) -> Result {
        if let removed = unwrap(text, start, end, wrapper.pairs) { return removed }
        let selected = text.slice(start, end)
        let (open, close) = wrapper.apply(selected.utf16.contains(newline))
        return Result(value: text.replacing(start, end, with: open + selected + close),
                      selectionStart: start + count(open), selectionEnd: end + count(open))
    }

    /// インラインコードは改行をまたげないので、空でない行ごとに囲む。
    private static func inlineCode(_ text: Text, _ start: Int, _ end: Int) -> Result {
        let selected = text.slice(start, end)
        // 選択がなければ空の組を入れ、間にキャレットを置く。
        if selected.isEmpty {
            // 空のコードの間にキャレットがあれば、同じ操作で外す。
            if let outside = unwrap(text, start, end, [("`", "`")]) { return outside }
            return Result(value: text.replacing(start, end, with: "``"), selectionStart: start + 1, selectionEnd: start + 1)
        }
        let lines = selected.components(separatedBy: "\n")
        let filled = lines.filter { !$0.isEmpty }
        let wrapped = !filled.isEmpty && filled.allSatisfy { count($0) >= 2 && $0.hasPrefix("`") && $0.hasSuffix("`") }
        if wrapped {
            let next = lines.map { $0.isEmpty ? $0 : String($0.dropFirst().dropLast()) }.joined(separator: "\n")
            return Result(value: text.replacing(start, end, with: next), selectionStart: start, selectionEnd: start + count(next))
        }
        if lines.count == 1, let outside = unwrap(text, start, end, [("`", "`")]) { return outside }
        let next = lines.map { $0.isEmpty ? $0 : "`\($0)`" }.joined(separator: "\n")
        let single = lines.count == 1
        return Result(value: text.replacing(start, end, with: next),
                      selectionStart: single ? start + 1 : start, selectionEnd: single ? end + 1 : start + count(next))
    }

    /// 選択が触れる最初の行頭と最後の行末。改行の直後で終わる選択は、次の行まで含めない。
    private static func lineRange(_ text: Text, _ start: Int, _ end: Int) -> (Int, Int) {
        var lineStart = start
        while lineStart > 0, text.char(at: lineStart - 1) != newline { lineStart -= 1 }
        let lastChar = end > start && text.char(at: end - 1) == newline ? end - 1 : end
        return (lineStart, text.indexOfNewline(from: lastChar) ?? text.length)
    }

    private static func quote(_ text: Text, _ start: Int, _ end: Int) -> Result {
        let (lineStart, lineEnd) = lineRange(text, start, end)
        let lines = text.slice(lineStart, lineEnd).components(separatedBy: "\n")
        let allQuoted = lines.allSatisfy { $0.hasPrefix("> ") }
        let next = lines.map { allQuoted ? String($0.dropFirst(2)) : "> \($0)" }.joined(separator: "\n")
        // キャレットだけのときは範囲を選ばず、記号の直後に置く（最初の入力で記号が置き換わらないように）。
        if start == end, lines.count == 1 {
            let caret = max(lineStart, start + count(next) - count(lines[0]))
            return Result(value: text.replacing(lineStart, lineEnd, with: next), selectionStart: caret, selectionEnd: caret)
        }
        return Result(value: text.replacing(lineStart, lineEnd, with: next), selectionStart: lineStart, selectionEnd: lineStart + count(next))
    }

    private static let fenceOpen = "```\n"
    private static let fenceClose = "\n```"

    /// フェンスは独立した行に置く必要があるので、選択行の全体を囲む。適用で改行を足さないため、同じ操作で元に戻る。
    /// `open` から始まる開始フェンス行と、`close` から始まる終了フェンス行が、本文全体で同じブロックの対か。
    private static func isFencePair(_ text: Text, open: Int, close: Int) -> Bool {
        var offset = 0
        var opener: Int?
        for line in text.value.components(separatedBy: "\n") {
            if let o = opener {
                if line == "```" {
                    if o == open, offset == close { return true }
                    opener = nil
                }
            } else if line.hasPrefix("```") { opener = offset }
            offset += count(line) + 1
        }
        return false
    }

    private static func codeBlock(_ text: Text, _ start: Int, _ end: Int) -> Result {
        let selected = text.slice(start, end)
        let o = count(fenceOpen), c = count(fenceClose)
        if count(selected) >= o + c, selected.hasPrefix(fenceOpen), selected.hasSuffix(fenceClose) {
            let inner = (selected as NSString).substring(with: NSRange(location: o, length: count(selected) - o - c))
            // 両端が本文全体で同じブロックの開始・終了のときだけ外す。
            if isFencePair(text, open: start, close: end - 3) {
                return Result(value: text.replacing(start, end, with: inner), selectionStart: start, selectionEnd: start + count(inner))
            }
        }
        let (lineStart, lineEnd) = lineRange(text, start, end)
        let inner = text.slice(lineStart, lineEnd)
        // 既存のコードブロックの内側なら、新しいフェンスを足さずにそのブロックを外す（開始と終了が同じブロックの対のときだけ）。
        if let removed = unwrapEnclosing(text, start, end, lineStart, lineEnd) { return removed }
        let value = text.replacing(lineStart, lineEnd, with: fenceOpen + inner + fenceClose)
        // キャレットだけのときは、フェンス内の元の位置にキャレットを戻す。
        if start == end {
            let caret = lineStart + o + (start - lineStart)
            return Result(value: value, selectionStart: caret, selectionEnd: caret)
        }
        return Result(value: value, selectionStart: lineStart + o, selectionEnd: lineStart + o + count(inner))
    }

    /// 選択行が複数行のコードブロックの内側にあれば、前後のフェンス行を取り除く。
    /// 言語指定付きの開始行も数え、開始と終了を対にして、選択全体が同じブロックに収まる場合だけ外す。
    private static func unwrapEnclosing(_ text: Text, _ start: Int, _ end: Int, _ lineStart: Int, _ lineEnd: Int) -> Result? {
        var offset = 0
        var opener: (start: Int, lineEnd: Int)?
        for line in text.value.components(separatedBy: "\n") {
            let length = count(line)
            if let open = opener {
                if line == "```" {
                    // 対になった [開始行, 終了行]。選択行がこの内側に収まるか。
                    if open.lineEnd + 1 <= lineStart, offset - 1 >= lineEnd {
                        let inner = text.slice(open.lineEnd + 1, offset - 1)
                        let value = text.replacing(open.start, offset + length, with: inner)
                        let shift = open.lineEnd + 1 - open.start
                        // 選択が内側の末尾を超えていても（末尾の改行を含むなど）、解除後の本文長を超えないようにする。
                        let innerEnd = start - shift + max(0, min(end, offset - 1) - start)
                        return Result(value: value, selectionStart: start - shift, selectionEnd: start == end ? start - shift : innerEnd)
                    }
                    opener = nil
                }
            } else if line.hasPrefix("```") {
                opener = (offset, offset + length)
            }
            offset += length + 1
        }
        return nil
    }

    private static let wholeLink = try! NSRegularExpression(pattern: #"^\[([\s\S]*?)\]\("#)
    private static let linkTail = try! NSRegularExpression(pattern: #"^\]\("#)

    /// 各位置から始まる URL 欄（`(` の直後）の終わり（対応する `)` の位置）を、1回の逆向き走査でまとめて求める。
    /// 空白で打ち切られる、または閉じる `)` がなければ -1。位置ごとに末尾を読み直さないので、未完了の括弧が続いても線形。
    private static func destinationEnds(_ text: Text) -> [Int] {
        var ends = Array(repeating: -1, count: text.length + 2)
        var at = text.length - 1
        while at >= 0 {
            let unit = text.char(at: at)
            if unit == 32 || unit == 10 || unit == 9 { ends[at] = -1 }
            else if unit == 41 { ends[at] = at }
            else if unit == 40 {
                let inner = ends[at + 1]
                ends[at] = inner >= 0 ? ends[inner + 1] : -1
            } else { ends[at] = ends[at + 1] }
            at -= 1
        }
        return ends
    }

    /// `(` の直後から、対応する `)` の次の位置までのUTF-16長。括弧は深さを数え、空白があれば nil（MfmDocument の解析と同じ）。
    private static func destinationLength(_ text: String) -> Int? {
        var nesting = 0
        for (index, unit) in text.utf16.enumerated() {
            if unit == 32 || unit == 10 || unit == 9 { return nil }
            if unit == 40 { nesting += 1 }
            if unit == 41 {
                if nesting == 0 { return index + 1 }
                nesting -= 1
            }
        }
        return nil
    }

    private static func link(_ text: Text, _ start: Int, _ end: Int, _ placeholder: Placeholder?) -> Result {
        let selected = text.slice(start, end)
        // 選択したリンク全体、またはラベルだけを選んだ場合はリンクを外す。
        let full = NSRange(location: 0, length: count(selected))
        if let match = wholeLink.firstMatch(in: selected, range: full),
           destinationLength((selected as NSString).substring(from: match.range.length)) == count(selected) - match.range.length {
            let label = (selected as NSString).substring(with: match.range(at: 1))
            return Result(value: text.replacing(start, end, with: label), selectionStart: start, selectionEnd: start + count(label))
        }
        // URL欄だけを選んでいる（リンクを作った直後）場合はリンクを外す。
        if start >= 2, end < text.length, text.slice(start - 2, start) == "](", text.char(at: end) == UniChar(UInt8(ascii: ")")),
           selected.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
           let open = linkOpen(text, urlStart: start, remembered: placeholder?.linkOpen) {
            let label = text.slice(open + 1, start - 2)
            return Result(value: text.replacing(open, end + 1, with: label), selectionStart: open, selectionEnd: open + count(label))
        }
        let rest = text.slice(from: end)
        if start > 0, text.char(at: start - 1) == UniChar(UInt8(ascii: "[")),
           let tail = linkTail.firstMatch(in: rest, range: NSRange(location: 0, length: count(rest))),
           let length = destinationLength((rest as NSString).substring(from: tail.range.length)) {
            return Result(value: text.replacing(start - 1, end + tail.range.length + length, with: selected),
                          selectionStart: start - 1, selectionEnd: start - 1 + count(selected))
        }
        // 直前に入れた雛形を選んだまま、もう一度押したときは雛形（と足した区切りの空白）を取り除く。
        if let placeholder, placeholder.linkOpen == nil, selected == "https://" {
            let removeEnd = placeholder.separator && end < text.length && text.char(at: end) == 32 ? end + 1 : end
            return Result(value: text.replacing(start, removeEnd, with: ""), selectionStart: start, selectionEnd: start)
        }
        let url = "https://"
        // 選択がなければ、空の表示名のリンク（本文で何も表示されない）を作らず、URLの雛形だけを入れて選択する。
        // 入力したURL自体が表示名になり、そのままタップできる。
        if selected.isEmpty {
            // 後ろに文字が続くと、それもURLとして読まれるので、選択範囲の外に区切りの空白を入れる。
            let next = end < text.length ? text.char(at: end) : 32
            let separator = next == 32 || next == newline || next == 9 ? "" : " "
            return Result(value: text.replacing(start, end, with: url + separator), selectionStart: start, selectionEnd: start + count(url),
                          insertedPlaceholder: true, addedSeparator: !separator.isEmpty)
        }
        let urlStart = start + count(selected) + 3
        return Result(value: text.replacing(start, end, with: "[\(selected)](\(url))"),
                      selectionStart: urlStart, selectionEnd: urlStart + count(url), createdLinkOpen: start)
    }

    /// URL 欄（`urlStart` は `](` の直後）を持つリンクの `[` の位置。
    /// 直前に作ったリンクなら、そのとき挿入した位置を使う。そうでなければ、投稿側の解析と同じく行頭から前向きに読み、
    /// 最初の `[` から最初の `](` までを表示名とするリンクのうち、この `](` で終わるものを探す。
    private static func linkOpen(_ text: Text, urlStart: Int, remembered: Int?) -> Int? {
        let close = urlStart - 2
        if let remembered, remembered >= 0, remembered < close, text.char(at: remembered) == UniChar(UInt8(ascii: "[")) { return remembered }
        let length = text.length
        let bracket = UniChar(UInt8(ascii: "[")), backtick = UniChar(UInt8(ascii: "`"))
        let ends = destinationEnds(text)
        // 各位置が属する行の種類（0=通常、1=引用、2=見出し）。引用と見出しは独立した本文なので、そこから始めた表示名は境界で止まる。
        let units16 = Array(text.value.utf16)
        let kinds = ComposerHighlight.lineKinds(units16)
        let blockEnds = ComposerHighlight.blockEnds(units16, kinds: kinds)
        // 各位置以降で最初の閉じ記号（`\]` / `\)`）の位置。逆向きの走査で1回だけ求める。
        let mathClosers: [[Int]] = [UniChar(UInt8(ascii: "]")), UniChar(UInt8(ascii: ")"))].map { closer in
            var next = Array(repeating: -1, count: length + 2)
            var index = length - 1
            while index >= 0 {
                next[index] = index + 1 < length && text.char(at: index) == UniChar(UInt8(ascii: "\\")) && text.char(at: index + 1) == closer ? index : next[index + 1]
                index -= 1
            }
            return next
        }
        var unclosedPlain = false
        func has(_ token: String, at index: Int) -> Bool {
            let units = Array(token.utf16)
            guard index + units.count <= length else { return false }
            for (offset, unit) in units.enumerated() where text.char(at: index + offset) != unit { return false }
            return true
        }
        func find(_ token: String, from: Int) -> Int? {
            var scan = from
            while scan + token.utf16.count <= length {
                if has(token, at: scan) { return scan }
                scan += 1
            }
            return nil
        }
        var unclosedFence = false
        /// コード（インラインコード、閉じたコードブロック）の開始なら、その直後の位置。投稿側はコードの中の `[` や `](` を文字として扱う。
        func skipCode(_ at: Int) -> Int? {
            let first = text.char(at: at)
            // `<plain>…</plain>` と数式 `\[…\]`・`\(…\)` も文字どおりに扱う。閉じ記号がなければ、それ以降の同じ開始記号も成立しない。
            if first == UniChar(UInt8(ascii: "<")), !unclosedPlain, has("<plain>", at: at) {
                if let close = find("</plain>", from: at + 7) { return close + 8 }
                unclosedPlain = true
                return nil
            }
            if first == UniChar(UInt8(ascii: "\\")), at + 1 < length {
                let next = text.char(at: at + 1)
                let which = next == bracket ? 0 : next == UniChar(UInt8(ascii: "(")) ? 1 : -1
                if which >= 0 {
                    let close = mathClosers[which][at + 2]
                    if close >= 0 { return close + 2 }
                }
                // バックスラッシュの直後の文字はエスケープで、リンクの記号ではない（改行はエスケープしない）。
                return next == newline ? at + 1 : at + 2
            }
            guard first == backtick else { return nil }
            // コードブロック。投稿側は、開始の ``` から最初の ``` までを（行頭や行末に関係なく）コードとして扱う。
            if at + 2 < length, text.char(at: at + 1) == backtick, text.char(at: at + 2) == backtick {
                if unclosedFence { return nil }
                if let close = find("```", from: at + 3) { return close + 3 }
                unclosedFence = true
                return nil
            }
            var scan = at + 1
            while scan < length, text.char(at: scan) != newline {
                if text.char(at: scan) == backtick { return scan > at + 1 ? scan + 1 : nil }
                scan += 1
            }
            return nil
        }
        struct Cache { var index: Int; var found: Bool; var kind: UInt8 }
        /// `at` の `[` から最初の `](` を `close` までの範囲で探す。引用の `[` なら引用の末尾、見出しの `[` なら行末で止める。見つからなければ index は止めた位置（範囲を越えたら Int.max）。
        func search(_ at: Int, _ kind: UInt8) -> Cache {
            var scan = at + 1
            // 引用・見出しの本文の終端。ここを越えるコード・数式は、その本文の外のものとして扱う。
            let bound = blockEnds[at]
            while scan <= close {
                if let after = skipCode(scan) {
                    if after <= bound { scan = after; continue }
                    scan += text.char(at: scan) == UniChar(UInt8(ascii: "\\")) && scan + 1 < length && text.char(at: scan + 1) != newline ? 2 : 1
                    continue
                }
                let unit = text.char(at: scan)
                if kind != 0, unit == newline, kind == 2 || scan + 1 >= length || kinds[scan + 1] != 1 { return Cache(index: scan, found: false, kind: kind) }
                if unit == UniChar(UInt8(ascii: "]")), scan + 1 < length, text.char(at: scan + 1) == UniChar(UInt8(ascii: "(")) {
                    return Cache(index: scan, found: true, kind: kind)
                }
                scan += 1
            }
            return Cache(index: Int.max, found: false, kind: kind)
        }
        var at = 0
        var cache: Cache?
        while at < close {
            if let after = skipCode(at) {
                // 引用・見出しの中で始まるコードは、その本文の中で閉じるものだけを読み飛ばす。
                if after <= blockEnds[at] { at = after; continue }
                // 本文の外で閉じる数式は成立しない。`\[` のバックスラッシュと直後の1文字はエスケープとして読み飛ばす。
                at += text.char(at: at) == UniChar(UInt8(ascii: "\\")) && at + 1 < length && text.char(at: at + 1) != newline ? 2 : 1
                continue
            }
            let unit = text.char(at: at)
            // `$[` は MFM 関数の開始で、リンクの `[` ではない。
            if unit == UniChar(UInt8(ascii: "$")), at + 1 < length, text.char(at: at + 1) == bracket,
               isFunctionHeader(text, at + 2) { at += 2; continue }
            guard unit == bracket else { at += 1; continue }
            let kind = kinds[at]
            if cache == nil || cache!.kind != kind || at >= cache!.index { cache = search(at, kind) }
            let found = cache!
            if !found.found {
                if found.index == Int.max { return nil }
                at = found.index; continue
            }
            if found.index == close { return at }
            if found.index > close { return nil }
            // 途中の `[` はどれも同じ `](` に対応するので、URL が無効ならその `](` の後ろまで読み飛ばす。
            let end = ends[found.index + 2]
            at = end >= 0 ? end + 1 : found.index + 2
        }
        return nil
    }

    /// `from` が MFM 関数の `名前[.引数]` と、その後の空白で始まるか。`$[100](…)` のように名前の後が空白でなければ関数ではない。
    private static func isFunctionHeader(_ text: Text, _ from: Int) -> Bool {
        func word(_ unit: UniChar) -> Bool { (48...57).contains(unit) || (65...90).contains(unit) || (97...122).contains(unit) || unit == 95 }
        var at = from
        while at < text.length, word(text.char(at: at)) { at += 1 }
        guard at > from else { return false }
        if at < text.length, text.char(at: at) == 46 {
            at += 1
            let argsStart = at
            while at < text.length, word(text.char(at: at)) || [61, 44, 43, 46, 45].contains(text.char(at: at)) { at += 1 }
            // `.` の後には引数が1文字以上必要（`No. 1` の `.` は関数の区切りではない）。
            guard at > argsStart else { return false }
        }
        return at < text.length && [32, 9, newline].contains(text.char(at: at))
    }

}
