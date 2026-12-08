import Foundation

/// 入力欄の書式ツールバーが挿入するMFM記法。Web版 `composerFormat.ts` と同じ規則で、位置はUTF-16オフセットで扱う。
enum ComposerFormat: CaseIterable, Sendable {
    case bold, italic, strike, link, quote, inlineCode, codeBlock

    struct Result: Equatable {
        let value: String
        let selectionStart: Int
        let selectionEnd: Int
    }

    private var wrapper: (open: String, close: String)? {
        switch self {
        case .bold: return ("**", "**")
        case .italic: return ("*", "*")
        case .strike: return ("~~", "~~")
        case .inlineCode: return ("`", "`")
        default: return nil
        }
    }

    /// 選択範囲に書式を適用する。囲み系はすでに付いていれば外す。
    static func apply(_ format: ComposerFormat, to value: String, selectionStart: Int, selectionEnd: Int) -> Result {
        let text = Array(value.utf16)
        let start = max(0, min(selectionStart, selectionEnd, text.count))
        let end = min(text.count, max(selectionStart, selectionEnd))
        switch format {
        case .quote: return quote(text, start, end)
        case .codeBlock: return codeBlock(text, start, end)
        case .link: return link(text, start, end)
        default: return wrap(text, start, end, format.wrapper!)
        }
    }

    private static func string(_ units: some Sequence<UInt16>) -> String {
        String(decoding: Array(units), as: UTF16.self)
    }
    private static func units(_ value: String) -> [UInt16] { Array(value.utf16) }
    private static func has(_ text: [UInt16], _ marker: [UInt16], at index: Int) -> Bool {
        index >= 0 && index + marker.count <= text.count && Array(text[index..<index + marker.count]) == marker
    }

    private static func wrap(_ text: [UInt16], _ start: Int, _ end: Int, _ marks: (open: String, close: String)) -> Result {
        let open = units(marks.open), close = units(marks.close)
        let selected = Array(text[start..<end])
        if selected.count >= open.count + close.count, has(selected, open, at: 0), has(selected, close, at: selected.count - close.count) {
            let inner = Array(selected[open.count..<selected.count - close.count])
            return Result(value: string(text[..<start] + inner + text[end...]), selectionStart: start, selectionEnd: start + inner.count)
        }
        if start >= open.count, has(text, open, at: start - open.count), has(text, close, at: end) {
            return Result(value: string(text[..<(start - open.count)] + selected + text[(end + close.count)...]),
                          selectionStart: start - open.count, selectionEnd: end - open.count)
        }
        return Result(value: string(text[..<start] + open + selected + close + text[end...]),
                      selectionStart: start + open.count, selectionEnd: end + open.count)
    }

    private static func quote(_ text: [UInt16], _ start: Int, _ end: Int) -> Result {
        let newline = UInt16(ascii: "\n")
        var lineStart = start
        while lineStart > 0, text[lineStart - 1] != newline { lineStart -= 1 }
        let lineEnd = text[end...].firstIndex(of: newline) ?? text.count
        let lines = text[lineStart..<lineEnd].split(separator: newline, omittingEmptySubsequences: false).map { Array($0) }
        let marker = units("> ")
        let allQuoted = lines.allSatisfy { has($0, marker, at: 0) }
        var next: [UInt16] = []
        for (index, line) in lines.enumerated() {
            if index > 0 { next.append(newline) }
            next += allQuoted ? Array(line.dropFirst(marker.count)) : marker + line
        }
        return Result(value: string(text[..<lineStart] + next + text[lineEnd...]), selectionStart: lineStart, selectionEnd: lineStart + next.count)
    }

    private static func codeBlock(_ text: [UInt16], _ start: Int, _ end: Int) -> Result {
        let newline = UInt16(ascii: "\n")
        let before = start > 0 && text[start - 1] != newline ? "\n" : ""
        let after = end < text.count && text[end] != newline ? "\n" : ""
        let open = units("\(before)```\n"), close = units("\n```\(after)")
        return Result(value: string(text[..<start] + open + text[start..<end] + close + text[end...]),
                      selectionStart: start + open.count, selectionEnd: end + open.count)
    }

    private static func link(_ text: [UInt16], _ start: Int, _ end: Int) -> Result {
        let url = "https://"
        let urlStart = start + (end - start) + 3
        return Result(value: string(text[..<start] + units("[") + text[start..<end] + units("](\(url))") + text[end...]),
                      selectionStart: urlStart, selectionEnd: urlStart + url.utf16.count)
    }
}
