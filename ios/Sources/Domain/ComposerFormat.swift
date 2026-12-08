import Foundation

/// 入力欄の書式ツールバーが挿入するMFM記法。Web版 `composerFormat.ts` と同じ規則で、位置はUTF-16オフセットで扱う。
/// 斜体は `*x*` が日本語に効かず太字の `**` と区別できないため `<i>`、複数行の取り消し線は `<s>` を使う。
enum ComposerFormat: CaseIterable, Sendable {
    case bold, italic, strike, link, quote, inlineCode, codeBlock

    struct Result: Equatable {
        let value: String
        let selectionStart: Int
        let selectionEnd: Int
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
    static func apply(_ format: ComposerFormat, to value: String, selectionStart: Int, selectionEnd: Int) -> Result {
        let text = Text(value)
        let start = max(0, min(selectionStart, selectionEnd, text.length))
        let end = min(text.length, max(selectionStart, selectionEnd))
        switch format {
        case .quote: return quote(text, start, end)
        case .codeBlock: return codeBlock(text, start, end)
        case .link: return link(text, start, end)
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

    private static func quote(_ text: Text, _ start: Int, _ end: Int) -> Result {
        var lineStart = start
        while lineStart > 0, text.char(at: lineStart - 1) != newline { lineStart -= 1 }
        // 改行の直後で終わる選択は、次の行まで含めない。
        let lastChar = end > start && text.char(at: end - 1) == newline ? end - 1 : end
        let lineEnd = text.indexOfNewline(from: lastChar) ?? text.length
        let lines = text.slice(lineStart, lineEnd).components(separatedBy: "\n")
        let allQuoted = lines.allSatisfy { $0.hasPrefix("> ") }
        let next = lines.map { allQuoted ? String($0.dropFirst(2)) : "> \($0)" }.joined(separator: "\n")
        return Result(value: text.replacing(lineStart, lineEnd, with: next), selectionStart: lineStart, selectionEnd: lineStart + count(next))
    }

    private static let fenceOpen = "```\n"
    private static let fenceClose = "\n```"

    private static func codeBlock(_ text: Text, _ start: Int, _ end: Int) -> Result {
        let selected = text.slice(start, end)
        let o = count(fenceOpen), c = count(fenceClose)
        if count(selected) >= o + c, selected.hasPrefix(fenceOpen), selected.hasSuffix(fenceClose) {
            let inner = (selected as NSString).substring(with: NSRange(location: o, length: count(selected) - o - c))
            return Result(value: text.replacing(start, end, with: inner), selectionStart: start, selectionEnd: start + count(inner))
        }
        if start >= o, end + c <= text.length, text.slice(start - o, start) == fenceOpen, text.slice(end, end + c) == fenceClose {
            return Result(value: text.replacing(start - o, end + c, with: selected), selectionStart: start - o, selectionEnd: start - o + count(selected))
        }
        let before = start > 0 && text.char(at: start - 1) != newline ? "\n" : ""
        let after = end < text.length && text.char(at: end) != newline ? "\n" : ""
        let open = before + fenceOpen, close = fenceClose + after
        return Result(value: text.replacing(start, end, with: open + selected + close),
                      selectionStart: start + count(open), selectionEnd: end + count(open))
    }

    private static let wholeLink = try! NSRegularExpression(pattern: #"^\[([^\]]*)\]\([^)\s]*\)$"#)
    private static let linkTail = try! NSRegularExpression(pattern: #"^\]\([^)\s]*\)"#)

    private static func link(_ text: Text, _ start: Int, _ end: Int) -> Result {
        let selected = text.slice(start, end)
        // 選択したリンク全体、またはラベルだけを選んだ場合はリンクを外す。
        let full = NSRange(location: 0, length: count(selected))
        if let match = wholeLink.firstMatch(in: selected, range: full) {
            let label = (selected as NSString).substring(with: match.range(at: 1))
            return Result(value: text.replacing(start, end, with: label), selectionStart: start, selectionEnd: start + count(label))
        }
        let rest = text.slice(from: end)
        if start > 0, text.char(at: start - 1) == UniChar(UInt8(ascii: "[")),
           let tail = linkTail.firstMatch(in: rest, range: NSRange(location: 0, length: count(rest))) {
            return Result(value: text.replacing(start - 1, end + tail.range.length, with: selected),
                          selectionStart: start - 1, selectionEnd: start - 1 + count(selected))
        }
        let url = "https://"
        let urlStart = start + count(selected) + 3
        return Result(value: text.replacing(start, end, with: "[\(selected)](\(url))"),
                      selectionStart: urlStart, selectionEnd: urlStart + count(url))
    }
}
