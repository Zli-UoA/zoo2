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

    /// 正規表現の `\s` と同じ空白（全角空白や改行を含む）。見出しの `#` の後に文字があるかの判定に使う。
    static func isWhitespace(_ unit: UInt16) -> Bool {
        switch unit {
        case 9...13, 32, 0x85, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000: return true
        default: return false
        }
    }

    /// 各位置が属する行の種類。0=通常、1=引用（行頭が `>`）、2=見出し（`#` が1〜6個と空白の後に文字がある）。
    /// 引用と見出しは、投稿側でその行（引用なら連続する引用行）が独立した本文として解析されるので、表示名の探索の境界に使う。
    static func lineKinds(_ units: [UInt16], masked: [Bool]? = nil) -> [UInt8] {
        var kinds = Array(repeating: UInt8(0), count: units.count)
        var start = 0
        while start < units.count {
            var end = start
            while end < units.count, units[end] != 10 { end += 1 }
            var kind: UInt8 = 0
            if units[start] == 62, !(masked?[start] ?? false) { kind = 1 }
            else {
                var at = start
                while at < end, at - start < 3, units[at] == 32 { at += 1 }
                let hashes = at
                while at < end, units[at] == 35 { at += 1 }
                if at > hashes, at - hashes <= 6, at < end, units[at] == 32 || units[at] == 9 {
                    while at < end, units[at] == 32 || units[at] == 9 { at += 1 }
                    if at < end, !isWhitespace(units[at]) { kind = 2 }
                }
            }
            for index in start..<end { kinds[index] = kind }
            if end < units.count { kinds[end] = kind }
            start = end + 1
        }
        return kinds
    }

    /// 各位置が属する本文の終端（引用なら連続する引用行の最後の改行の位置、見出しならその行の末尾）。通常の行は Int.max。
    /// ブロックごとに1回の逆向き走査で求め、同じブロック内の後続リンクでも使い回す。
    static func blockEnds(_ units: [UInt16], kinds: [UInt8]) -> [Int] {
        var ends = Array(repeating: Int.max, count: units.count)
        var lines: [(start: Int, end: Int)] = []
        var start = 0
        while start < units.count {
            var end = start
            while end < units.count, units[end] != 10 { end += 1 }
            lines.append((start, end))
            start = end + 1
        }
        var next: (kind: UInt8, blockEnd: Int)?
        for line in lines.reversed() {
            let kind = kinds[line.start]
            var blockEnd = Int.max
            if kind == 2 { blockEnd = line.end }
            else if kind == 1 { blockEnd = next?.kind == 1 ? next!.blockEnd : line.end }
            for index in line.start...min(line.end, units.count - 1) { ends[index] = blockEnd }
            next = (kind, blockEnd)
        }
        return ends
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
        /// 各位置から始まるリンクの URL 欄の終わり。リンクを調べるときに1回だけ求め、`[` や `(` が大量にあっても二乗にならないようにする。
        var destinationEnds: [Int]?

        init(_ units: [UInt16]) {
            self.units = units
            flags = Array(repeating: [], count: units.count)
            masked = Array(repeating: false, count: units.count)
        }

        static let newline: UInt16 = 10

        mutating func run() {
            guard !units.isEmpty else { return }
            protectedRanges()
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

        /// コードブロックと `<plain>…</plain>` を、先に始まる方が後の方を飲み込む順で確定する。
        /// どちらも内側は他の書式・引用を解釈しない（フェンスの中の `<plain>` や、plain の中のフェンスはただの文字）。
        mutating func protectedRanges() {
            let all = lines()
            let closers = all.indices.filter { line(all[$0], equals: "```") }
            var closerIndex = 0
            var fence: (start: Int, open: Int, close: Int)?
            var plain: (start: Int, end: Int)?
            var inline: (start: Int, close: Int)?
            var inlineDone = false
            var plainClose: Int?
            var fenceDone = false, plainDone = false
            var lineIndex = 0
            var at = 0
            while at < units.count {
                if !fenceDone, fence == nil || fence!.start < at {
                    fence = nil
                    while lineIndex < all.count, all[lineIndex].0 < at { lineIndex += 1 }
                    while lineIndex < all.count, !(has("```", at: all[lineIndex].0) && all[lineIndex].0 + 3 <= all[lineIndex].1) { lineIndex += 1 }
                    if lineIndex < all.count {
                        while closerIndex < closers.count, closers[closerIndex] <= lineIndex { closerIndex += 1 }
                        if closerIndex < closers.count { fence = (all[lineIndex].0, lineIndex, closers[closerIndex]) } else { fenceDone = true }
                    } else { fenceDone = true }
                }
                if !plainDone, plain == nil || plain!.start < at {
                    plain = nil
                    var position = at
                    while position < units.count, !has("<plain>", at: position) { position += 1 }
                    // 見つけた閉じタグは、それより前から探した場合も同じ位置なので再利用する（探し直しで二乗にならないように）。
                    var close: Int?
                    if position < units.count {
                        if let cached = plainClose, cached >= position + 7 { close = cached }
                        else { close = find("</plain>", from: position + 7, multiline: true); plainClose = close }
                    }
                    if position < units.count, let close {
                        plain = (position, close + 8)
                    } else { plainDone = true }  // 閉じタグがなければ、以降の開始タグも成立しない
                }
                if !inlineDone, inline == nil || inline!.start < at {
                    inline = nextInlineCode(from: at)
                    if inline == nil { inlineDone = true }
                }
                // 先に始まるものが、後に始まるものを飲み込む。インラインコード内の `<plain>` や記号は文字として扱う。
                var starts: [(Int, Int)] = []  // (開始位置, 種類 0=フェンス 1=plain 2=インラインコード)
                if let fence { starts.append((fence.start, 0)) }
                if let plain { starts.append((plain.start, 1)) }
                if let inline { starts.append((inline.start, 2)) }
                guard let first = starts.min(by: { $0.0 < $1.0 || ($0.0 == $1.0 && $0.1 < $1.1) }) else { return }
                switch first.1 {
                case 0: protectFence(all, fence!); at = all[fence!.close].1
                case 1: mask(plain!.start..<plain!.end); at = plain!.end
                default: protectInlineCode(inline!); at = inline!.close + 1
                }
            }
        }

        mutating func mask(_ range: Range<Int>) {
            for index in range { masked[index] = true }
        }

        /// 改行も含めてブロック全体を塗り、開始・終了のフェンス行は記号として薄くする。
        mutating func protectFence(_ all: [(Int, Int)], _ fence: (start: Int, open: Int, close: Int)) {
            mark(fence.start..<all[fence.close].1, .codeBlock, mask: true)
            mark(all[fence.open].0..<all[fence.open].1, .marker, mask: true)
            mark(all[fence.close].0..<all[fence.close].1, .marker, mask: true)
        }

        /// `from` 以降で最初のインラインコード `[開始, 閉じ]`。1行内で、中身は空でない。
        func nextInlineCode(from: Int) -> (start: Int, close: Int)? {
            var at = from
            while at < units.count {
                guard units[at] == 96, !masked[at], !has("```", at: at) else { at += 1; continue }
                guard let close = find("`", from: at + 1, multiline: false) else { at = lineEnd(from: at); continue }
                if close > at + 1 { return (at, close) }
                at += 1
            }
            return nil
        }

        mutating func protectInlineCode(_ code: (start: Int, close: Int)) {
            mark(code.start..<(code.close + 1), [], mask: true)
            mark(code.start..<(code.start + 1), [.marker, .code], force: true)
            mark(code.close..<(code.close + 1), [.marker, .code], force: true)
            mark((code.start + 1)..<code.close, .code, force: true)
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

        /// 各位置が属する行の種類（`lineKinds`）。リンクを調べるときに1回だけ求める。
        var kinds: [UInt8]?
        mutating func lineKind(_ index: Int) -> UInt8 {
            if kinds == nil { kinds = ComposerHighlight.lineKinds(units, masked: masked) }
            return kinds![index]
        }

        /// 引用（連続する引用行）または見出し（その行）の本文の終端。ここを越える数式などは、その本文の外のものとして扱う。
        var blockEndsCache: [Int]?
        mutating func blockEnd(from index: Int, kind: UInt8) -> Int {
            if blockEndsCache == nil { _ = lineKind(index); blockEndsCache = ComposerHighlight.blockEnds(units, kinds: kinds!) }
            return blockEndsCache![index]
        }

        /// 各位置以降で最初の閉じ記号（`\]` / `\)`）の位置。逆向きの走査で1回だけ求めるので、探索位置が戻っても正しく、走査量は本文の長さに比例する。
        var mathClosers: [[Int]]?
        /// `\[…\]` / `\(…\)` の数式は文字どおりに扱う。`at` が数式の開始なら、閉じ記号の直後の位置。閉じ記号がなければ nil。
        mutating func mathEnd(_ at: Int) -> Int? {
            guard units[at] == 92, at + 1 < units.count else { return nil }
            let which = units[at + 1] == 91 ? 0 : units[at + 1] == 40 ? 1 : -1
            guard which >= 0 else { return nil }
            if mathClosers == nil {
                mathClosers = [UInt16(93), UInt16(41)].map { closer in
                    var next = Array(repeating: -1, count: units.count + 2)
                    var index = units.count - 1
                    while index >= 0 {
                        next[index] = index + 1 < units.count && units[index] == 92 && units[index + 1] == closer && !masked[index] ? index : next[index + 1]
                        index -= 1
                    }
                    return next
                }
            }
            let close = mathClosers![which][at + 2]
            return close >= 0 ? close + 2 : nil
        }

        mutating func link() {
            var at = 0
            var knownClose: (index: Int, found: Bool, kind: UInt8)?
            while at < units.count {
                // 数式 `\[…\]`・`\(…\)` は文字どおりに扱う。バックスラッシュの直後の `[` はエスケープで、リンクの開始ではない。
                if units[at] == 92, !masked[at] {
                    // 数式は本文（引用・見出し）の終端を越えない。越えるものは、バックスラッシュと直後の1文字をエスケープとして読み飛ばす。
                    let kind = lineKind(at)
                    if let after = mathEnd(at), kind == 0 || after <= blockEnd(from: at, kind: kind) { at = after; continue }
                    at += at + 1 < units.count && units[at + 1] != Self.newline ? 2 : 1
                    continue
                }
                guard units[at] == 91, !masked[at] else { at += 1; continue }
                // `$[関数名 ` は MFM 関数の開始で、リンクの `[` ではない（投稿側は関数を先に判定する）。
                if at > 0, units[at - 1] == 36, isFunctionHeader(at + 1) { at += 1; continue }
                // 表示名は最初の `[` から最初の `](` まで（投稿側の解析と同じ）。途中の `[` や単独の `]` は表示名に含める。
                // 同じ行で見つけた `](`（または見つからなかった位置）は使い回し、`[` が並んでも走査は線形に保つ。
                let kind = lineKind(at)
                if let known = knownClose, at < known.index, known.kind == kind {
                    if !known.found { at = known.index; continue }
                } else {
                    var scan = at + 1
                    // 表示名は改行やインラインコード（マスク済みの範囲）をまたげる。`](` はマスクの外のものだけを対象にする。
                    // 引用と見出しは独立した本文なので、引用の行から始めた探索は引用の末尾、見出しの行からは行末で止める。通常の行から始めた探索は投稿側と同じく、空行や引用の行も越える。
                    var found = false
                    let bound = kind == 0 ? Int.max : blockEnd(from: at, kind: kind)
                    while scan < units.count {
                        if units[scan] == 92, !masked[scan] {
                            // 数式は本文の終端を越えない。バックスラッシュと改行の組はエスケープではない。
                            if let after = mathEnd(scan), after <= bound { scan = after; continue }
                            scan += scan + 1 < units.count && units[scan + 1] != Self.newline ? 2 : 1
                            continue
                        }
                        if units[scan] == 93, !masked[scan], has("](", at: scan), !masked[scan + 1] { found = true; break }
                        if kind != 0, units[scan] == Self.newline, kind == 2 || scan + 1 >= units.count || lineKind(scan + 1) != 1 { break }
                        scan += 1
                    }
                    knownClose = (scan, found, kind)
                }
                let close = knownClose!.index
                if !knownClose!.found { at = max(at + 1, close); continue }
                guard close > at + 1, has("](", at: close),
                      has("http://", at: close + 2) || has("https://", at: close + 2),
                      let end = destinationEnd(from: close + 2),
                      end > close + 2 + (has("https://", at: close + 2) ? 8 : 7) else { at += 1; continue }
                mark(at..<(at + 1), .marker); mark((at + 1)..<close, .link)
                mark(close..<(end + 1), .marker)
                at = end + 1
            }
        }

        /// `from` が MFM 関数の `名前[.引数]` と、その後の空白で始まるか（`MfmDocument` の関数の判定と同じ形）。
        func isFunctionHeader(_ from: Int) -> Bool {
            func word(_ unit: UInt16) -> Bool { (48...57).contains(unit) || (65...90).contains(unit) || (97...122).contains(unit) || unit == 95 }
            var at = from
            while at < units.count, word(units[at]) { at += 1 }
            guard at > from else { return false }
            if at < units.count, units[at] == 46 {
                at += 1
                let argsStart = at
                while at < units.count, word(units[at]) || [61, 44, 43, 46, 45].contains(units[at]) { at += 1 }
                // `.` の後には引数が1文字以上必要（`No. 1` の `.` は関数の区切りではない）。
                guard at > argsStart else { return false }
            }
            return at < units.count && [32, 9, Self.newline].contains(units[at])
        }

        /// `(` の直後から、対応する `)` の位置。空白・マスク済みの範囲があれば nil。
        mutating func destinationEnd(from: Int) -> Int? {
            if destinationEnds == nil {
                var ends = Array(repeating: -1, count: units.count + 2)
                var at = units.count - 1
                while at >= 0 {
                    let unit = units[at]
                    if unit == 32 || unit == 9 || unit == Self.newline || masked[at] { ends[at] = -1 }
                    else if unit == 41 { ends[at] = at }
                    else if unit == 40 { let inner = ends[at + 1]; ends[at] = inner >= 0 ? ends[inner + 1] : -1 }
                    else { ends[at] = ends[at + 1] }
                    at -= 1
                }
                destinationEnds = ends
            }
            let end = destinationEnds![from]
            return end >= 0 ? end : nil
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
