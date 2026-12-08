import Foundation

/// 入力欄で即時に装飾する範囲を求める。基本の書式（太字・斜体・取り消し線・コード・コードブロック・引用・リンク）だけが対象で、
/// MFM固有の記法（`$[…]`、メンション、絵文字、ハッシュタグ、`<center>` など）は装飾しない。
/// 範囲はUTF-16オフセット。本文は変えず、装飾は表示だけに使う。
enum ComposerHighlight {
    struct Style: OptionSet, Hashable, Sendable {
        let rawValue: UInt16
        static let bold = Style(rawValue: 1 << 0)
        static let italic = Style(rawValue: 1 << 1)
        static let strike = Style(rawValue: 1 << 2)
        static let code = Style(rawValue: 1 << 3)
        static let codeBlock = Style(rawValue: 1 << 4)
        static let link = Style(rawValue: 1 << 5)
        static let quote = Style(rawValue: 1 << 6)
        /// 記号。消さずに薄く表示する。
        static let marker = Style(rawValue: 1 << 7)
    }

    struct Span: Equatable {
        let range: NSRange
        let style: Style
    }

    /// 同じ装飾が続く範囲ごとにまとめた結果。装飾のない範囲は含めない。
    static func spans(in text: String) -> [Span] {
        var scanner = Scanner(Array(text.utf16))
        scanner.run()
        return scanner.spans()
    }

    private struct Scanner {
        let units: [UInt16]
        var flags: [Style]
        /// 他の書式を解釈しない範囲（コード・`<plain>`）。
        var masked: [Bool]

        init(_ units: [UInt16]) {
            self.units = units
            flags = Array(repeating: [], count: units.count)
            masked = Array(repeating: false, count: units.count)
        }

        static let newline: UInt16 = 10

        mutating func run() {
            guard !units.isEmpty else { return }
            codeBlocks()
            plain()
            inlineCode()
            quotes()
            link()
            pair("**", "**", .bold, multiline: true, nonSpaceFirst: true)
            pair("<b>", "</b>", .bold, multiline: true)
            pair("<i>", "</i>", .italic, multiline: true)
            pair("<s>", "</s>", .strike, multiline: true)
            pair("~~", "~~", .strike, multiline: false)
            asteriskItalic()
        }

        /// 一時配列を作らずに比較する（長文で位置ごとに呼ばれるため）。
        func has(_ token: String, at index: Int) -> Bool {
            guard index >= 0 else { return false }
            var position = index
            for unit in token.utf16 {
                guard position < units.count, units[position] == unit else { return false }
                position += 1
            }
            return true
        }

        /// 行の範囲 [先頭, 行末)。
        func lines() -> [(Int, Int)] {
            var result: [(Int, Int)] = []
            var start = 0
            for (index, unit) in units.enumerated() where unit == Self.newline {
                result.append((start, index)); start = index + 1
            }
            result.append((start, units.count))
            return result
        }

        /// 範囲に装飾を足す。コードなどマスク済みの文字には、`force` でない限り外側の書式を付けない。
        mutating func mark(_ range: Range<Int>, _ style: Style, mask: Bool = false, force: Bool = false) {
            for index in range where force || mask || !masked[index] {
                flags[index].insert(style)
                if mask { masked[index] = true }
            }
        }

        /// 行が `token` だけ（末尾の空白は許す）か。
        func line(_ range: (Int, Int), equals token: String) -> Bool {
            guard has(token, at: range.0) else { return false }
            let rest = (range.0 + token.utf16.count)..<range.1
            return rest.allSatisfy { units[$0] == 32 || units[$0] == 9 || units[$0] == 13 }
        }

        mutating func codeBlocks() {
            let all = lines()
            let closers = all.indices.filter { line(all[$0], equals: "```") }
            var next = 0  // closers の中で、現在の行より後ろの最初の位置
            var index = 0
            while index < all.count {
                let (start, end) = all[index]
                guard has("```", at: start), start + 3 <= end else { index += 1; continue }
                while next < closers.count, closers[next] <= index { next += 1 }
                // 閉じフェンスがもうなければ、以降の開始フェンスも成立しない。
                guard next < closers.count else { break }
                let close = closers[next]
                // 改行も含めてブロック全体を塗り、開始・終了のフェンス行は記号として薄くする。
                mark(start..<all[close].1, .codeBlock, mask: true)
                mark(start..<end, .marker, mask: true)
                mark(all[close].0..<all[close].1, .marker, mask: true)
                index = close + 1
            }
        }

        mutating func plain() {
            var at = 0
            while at < units.count {
                guard !masked[at], has("<plain>", at: at) else { at += 1; continue }
                // 閉じタグがなければ、以降の開始タグも成立しないので打ち切る。
                guard let close = find("</plain>", from: at + 7, multiline: true) else { break }
                let end = close + 8
                for index in at..<end { masked[index] = true }
                at = end
            }
        }

        mutating func inlineCode() {
            var at = 0
            while at < units.count {
                guard units[at] == 96, !masked[at], !has("```", at: at) else { at += 1; continue }
                guard let close = find("`", from: at + 1, multiline: false) else { at = lineEnd(from: at); continue }
                if close > at + 1 {
                    mark(at..<(close + 1), [], mask: true)
                    mark(at..<(at + 1), [.marker, .code], force: true); mark(close..<(close + 1), [.marker, .code], force: true)
                    mark((at + 1)..<close, .code, force: true)
                    at = close + 1
                } else { at += 1 }
            }
        }

        /// `from` 以降で最初の改行（なければ末尾）の位置。単一行の探索に失敗したとき、その行の残りを読み飛ばすのに使う。
        func lineEnd(from: Int) -> Int {
            units[from...].firstIndex(of: Self.newline) ?? units.count
        }

        /// `from` 以降で最初の `token`。マスク範囲や（単一行なら）改行をまたがない。
        func find(_ token: String, from: Int, multiline: Bool) -> Int? {
            var at = from
            while at < units.count {
                if !multiline && units[at] == Self.newline { return nil }
                if !masked[at], has(token, at: at) { return at }
                at += 1
            }
            return nil
        }

        mutating func quotes() {
            for (start, end) in lines() where end - start >= 2 && units[start] == 62 && !masked[start] {
                // `>` の直後の半角空白は任意。ある場合だけ記号に含める。
                let markerEnd = units[start + 1] == 32 ? start + 2 : start + 1
                mark(start..<markerEnd, [.marker, .quote])
                if end > markerEnd { mark(markerEnd..<end, .quote) }
            }
        }

        mutating func link() {
            var at = 0
            while at < units.count {
                guard units[at] == 91, !masked[at] else { at += 1; continue }
                var close = at + 1
                while close < units.count, units[close] != 93, units[close] != 91, units[close] != Self.newline, !masked[close] { close += 1 }
                // ラベルに `[` は含められない。`]` が同じ行になければ、次の `[`（または行末）から調べ直す。
                if close >= units.count || units[close] != 93 { at = max(at + 1, close); continue }
                guard close > at + 1, has("](", at: close),
                      has("http://", at: close + 2) || has("https://", at: close + 2),
                      let end = destinationEnd(from: close + 2),
                      end > close + 2 + (has("https://", at: close + 2) ? 8 : 7) else { at += 1; continue }
                mark(at..<(at + 1), .marker); mark((at + 1)..<close, .link)
                mark(close..<(end + 1), .marker)
                at = end + 1
            }
        }

        /// `(` の直後から、対応する `)` の位置。空白があれば nil。
        func destinationEnd(from: Int) -> Int? {
            var nesting = 0
            var at = from
            // URL は 2000 文字まで（長い断片で走査が膨らまないように）。
            while at < units.count, at - from <= 2000 {
                let unit = units[at]
                if unit == 32 || unit == 9 || unit == Self.newline || masked[at] { return nil }
                if unit == 40 { nesting += 1 }
                if unit == 41 { if nesting == 0 { return at }; nesting -= 1 }
                at += 1
            }
            return nil
        }

        func isMarker(_ index: Int) -> Bool { flags[index].contains(.marker) }

        mutating func pair(_ open: String, _ close: String, _ style: Style, multiline: Bool, nonSpaceFirst: Bool = false) {
            let o = open.utf16.count, c = close.utf16.count
            var at = 0
            while at < units.count {
                guard has(open, at: at), !masked[at], !isMarker(at) else { at += 1; continue }
                guard let end = find(close, from: at + o, multiline: multiline) else {
                    // 閉じ記号がなければ、以降の開始記号（複数行なら本文の残り、単一行ならその行）も成立しない。
                    if multiline { break }
                    at = lineEnd(from: at) + 1; continue
                }
                if end == at + o { at += 1; continue }
                // `**` の直後が空白なら太字として解釈されない。
                if nonSpaceFirst, [32, 9, 10, 13, 12288].contains(units[at + o]) { at += 1; continue }
                mark(at..<(at + o), .marker); mark((at + o)..<end, style); mark(end..<(end + c), .marker)
                at = end + c
            }
        }

        /// `*x*` は、中身がASCIIの英数字と空白だけで、`**` の一部でないときだけ斜体として解釈される。
        mutating func asteriskItalic() {
            func plain(_ unit: UInt16) -> Bool {
                (48...57).contains(unit) || (65...90).contains(unit) || (97...122).contains(unit) || unit == 32 || unit == 9 || unit == 12288
            }
            var at = 0
            while at < units.count {
                guard units[at] == 42, !masked[at], !isMarker(at), !(at + 1 < units.count && units[at + 1] == 42),
                      !(at > 0 && units[at - 1] == 42) else { at += 1; continue }
                var close = at + 1
                while close < units.count, plain(units[close]) { close += 1 }
                if close > at + 1, close < units.count, units[close] == 42, !isMarker(close),
                   !(close + 1 < units.count && units[close + 1] == 42) {
                    mark(at..<(at + 1), .marker); mark((at + 1)..<close, .italic); mark(close..<(close + 1), .marker)
                    at = close + 1
                } else { at += 1 }
            }
        }

        func spans() -> [Span] {
            var result: [Span] = []
            var start = 0
            while start < flags.count {
                let style = flags[start]
                var end = start + 1
                while end < flags.count, flags[end] == style { end += 1 }
                if !style.isEmpty { result.append(Span(range: NSRange(location: start, length: end - start), style: style)) }
                start = end
            }
            return result
        }
    }
}
