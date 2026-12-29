import Foundation

/// 暗号化送信と表示で同じ文法を使う。全角英数字や連合先が続く名前を途中まで拾わない。
enum MentionSyntax {
    static let boundary = #"(?:^|[\s(\[{<（「『"'。、]|(?:\*\*|~~|<(?:b|i|s|small|center)>)(?=@@))"#
    static let warm = #"@@(?!(?i:channel|here)\.*(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+(?![A-Za-z0-9._@＠０-９Ａ-Ｚａ-ｚ＿－．-])"#
    static let mfm = warm + #"|@[A-Za-z0-9._-]+(?:@[A-Za-z0-9.:-]+)?"#
    private static let url = try! NSRegularExpression(pattern: #"(?i)https?://"#)

    /// 最初のグループは @ から始まる。URL 内の ~~ や括弧に続く @@ は候補から外す。
    static func matches(_ pattern: NSRegularExpression, in text: String, range: NSRange? = nil) -> [NSTextCheckingResult] {
        let full = NSRange(text.startIndex..., in: text)
        let matches = pattern.matches(in: text, range: range ?? full)
        guard !matches.isEmpty, text.contains("@@"), text.contains("://") else { return matches }
        let urls = url.matches(in: text, range: full)
        let units = Array(text.utf16)
        var index = 0, end = 0
        return matches.filter { match in
            let token = match.range(at: 1)
            guard token.length >= 2, units[token.location + 1] == 64 else { return true }
            while index < urls.count && urls[index].range.location < token.location {
                let start = urls[index].range.location
                if start >= end { end = mfmUrlEnd(in: units, from: start, end: units.count) }
                index += 1
            }
            return token.location >= end
        }
    }
}

enum MessageContent {
    enum Part: Equatable {
        case text(String)
        case link(String, URL)
        case emoji(String, URL)
        case mention(String, isSelf: Bool)
    }

    private static let links = try! NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    private static let codes = try! NSRegularExpression(pattern: #"(?=(:[^\s:]+:))"#)
    private static let literalCode = try! NSRegularExpression(pattern: #"(?s)```.*?```|`[^`\n]*`|<plain>.*?</plain>"#)
    // Web 版と同じ標準短縮名を同梱し、通信できない場合も本文を読めるようにする。
    private static let shortcodes: [String: String] = {
        guard let url = Bundle.main.url(forResource: "emoji-shortcodes", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let values = try? JSONDecoder().decode([String: String].self, from: data) else { return [:] }
        return values
    }()

    private static let mentions = try! NSRegularExpression(pattern: #"\#(MentionSyntax.boundary)(\#(MentionSyntax.warm)|@[A-Za-z0-9._-]+)(?![@A-Za-z0-9._-])"#)

    static func requiresMfm(_ text: String) -> Bool {
        text.rangeOfCharacter(from: CharacterSet(charactersIn: "*_~`<>[]\\#")) != nil ||
        text.contains("$[") || text.contains(":@") ||
        text.range(of: #"@[A-Za-z0-9._-]+@|(?im)^.+ (?:検索|search)$"#, options: .regularExpression) != nil
    }

    static func emojiCandidates(in text: String) -> [String] {
        emojiRanges(in: text).compactMap {
            Range($0, in: text).map { String(text[$0]) }
        }
    }

    static func emojiRanges(in text: String, range: NSRange? = nil) -> [NSRange] {
        codes.matches(in: text, range: range ?? NSRange(text.startIndex..., in: text)).map { $0.range(at: 1) }
    }

    static func linkMatches(in text: String) -> [NSTextCheckingResult] {
        links.matches(in: text, range: NSRange(text.startIndex..., in: text))
    }

    static func isStandardEmoji(_ code: String) -> Bool {
        code.hasPrefix(":") && code.hasSuffix(":") && shortcodes[String(code.dropFirst().dropLast())] != nil
    }

    static func emojiLabel(_ name: String) -> String {
        guard let reaction = ReactionEmoji.kitchenReaction(from: name) else { return name }
        return ReactionEmoji.kitchenLabel(reaction) ?? name
    }

    struct ResolvedMention: Equatable {
        let name: String
        let isSelf: Bool
    }

    private static func resolvedMention(_ raw: String, hasName: (String) -> Bool, resolve: (String) -> Bool?) -> ResolvedMention? {
        if let isSelf = resolve(raw) { return ResolvedMention(name: raw, isSelf: isSelf) }
        // 復号した宛先に完全一致する人がいなくても、別人に読み替えない。
        guard raw.hasSuffix("."), !hasName(raw) else { return nil }
        var name = raw
        while name.hasSuffix(".") { name.removeLast() }
        return resolve(name).map { ResolvedMention(name: name, isSelf: $0) }
    }

    static func mfmMentions(in text: String, hasName: (String) -> Bool = { _ in false }, resolve: (String) -> Bool?) -> [String: ResolvedMention] {
        let pattern = try! NSRegularExpression(pattern: #"@([A-Za-z0-9._-]+)"#)
        var result: [String: ResolvedMention] = [:]
        for match in pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let range = Range(match.range(at: 1), in: text) else { continue }
            let name = String(text[range])
            result[name] = resolvedMention(name, hasName: hasName, resolve: resolve)
        }
        return result
    }

    static func parse(_ text: String, mention: (String) -> Bool? = { _ in nil }, hasName: (String) -> Bool = { _ in false },
                      detectsLinks: Bool = true, emojiURL: (String) -> URL?) -> [Part] {
        let full = NSRange(text.startIndex..., in: text)
        var protected = literalCode.matches(in: text, range: full).map(\.range)
        var replacements: [(NSRange, Part)] = []
        func overlaps(_ range: NSRange) -> Bool {
            protected.contains { NSIntersectionRange($0, range).length > 0 }
        }
        let detectedLinks = detectsLinks ? linkMatches(in: text) : []
        for match in detectedLinks where !overlaps(match.range) {
            guard let range = Range(match.range, in: text) else { continue }
            // URL 内の :名前: はリンク先の一部なので、スタンプへ置き換えない。
            protected.append(match.range)
            guard let url = match.url, let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
                  url.host?.isEmpty == false, url.user == nil, url.password == nil else { continue }
            replacements.append((match.range, .link(String(text[range]), url)))
        }
        var emojiEnd = 0
        for match in codes.matches(in: text, range: full) {
            let candidate = match.range(at: 1)
            guard candidate.location >= emojiEnd, !overlaps(candidate), let range = Range(candidate, in: text) else { continue }
            let raw = String(text[range])
            if let url = emojiURL(raw) {
                replacements.append((candidate, .emoji(raw, url)))
            } else if let glyph = shortcodes[String(raw.dropFirst().dropLast())] {
                replacements.append((candidate, .text(glyph)))
            } else { continue }
            // 未登録の候補では進めず、時刻などの直後にあるスタンプの開始位置を保つ。
            emojiEnd = NSMaxRange(candidate)
            protected.append(candidate)
        }
        for match in MentionSyntax.matches(mentions, in: text) {
            var range = match.range(at: 1)
            guard !overlaps(range), let swiftRange = Range(range, in: text) else { continue }
            let raw = String(text[swiftRange])
            let prefixLength = raw.hasPrefix("@@") ? 2 : 1
            let name = String(raw.dropFirst(prefixLength))
            if let match = resolvedMention(name, hasName: hasName, resolve: mention) {
                range.length = prefixLength + match.name.utf16.count
                replacements.append((range, .mention(String(raw.prefix(range.length)), isSelf: match.isSelf)))
            }
        }
        var result: [Part] = []
        var cursor = text.startIndex
        for (nsRange, part) in replacements.sorted(by: { $0.0.location < $1.0.location }) {
            guard let range = Range(nsRange, in: text) else { continue }
            if cursor < range.lowerBound { result.append(.text(String(text[cursor..<range.lowerBound]))) }
            result.append(part)
            cursor = range.upperBound
        }
        if cursor < text.endIndex { result.append(.text(String(text[cursor...]))) }
        return result
    }
}
