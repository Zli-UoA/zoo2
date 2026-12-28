import Foundation

/// 暗号化チャンネルの送信に付ける、メンション（docs/e2ee.md の「メッセージ」の `mentions`）。サーバーは本文を読めないので、
/// 平文チャンネルでサーバーが本文から作るのと同じ規則（`backend/domains/notify/src/notifications.rs` の `extract_mentions`）で、送信側が作る。
typealias EncryptedMentions = Zoo_Mentions_V1_MessageMentions

extension EncryptedMentions {
    /// 投稿 API は従来のフィールド名と空配列・false を維持する。配信方法は暗号文の外側だけで使う。
    var routing: JSONValue {
        var fields: [String: JSONValue] = [
            "user_ids": .array(userIds.map(JSONValue.string)), "channel": .bool(channel), "here": .bool(here)
        ]
        if !warmUserIds.isEmpty { fields["warm_user_ids"] = .array(warmUserIds.map(JSONValue.string)) }
        return .object(fields)
    }

    private static let pattern = try! NSRegularExpression(pattern: #"\#(MentionSyntax.boundary)(\#(MentionSyntax.warm)|@[a-zA-Z0-9._-]+)"#)
    private static let punctuation = CharacterSet(charactersIn: ".,!?:;。、！？")

    /// `userIDForName` は、ユーザー名（大文字小文字は区別する）から、チャンネルのメンバーでなくてもよいユーザー ID を引く
    /// （メンバーでない ID は、サーバーが黙って無視する）。ユーザー名は、語のまま、なければ末尾の句読点を外して引く。
    static func extract(from content: String, userIDForName: (String) -> String?) -> EncryptedMentions {
        var ids = Set<String>()
        var ordinary = Set<String>()
        var result = EncryptedMentions()
        let text = content as NSString
        for match in pattern.matches(in: content, range: NSRange(location: 0, length: text.length)) {
            let token = text.substring(with: match.range(at: 1))
            let warm = token.hasPrefix("@@")
            let raw = String(token.dropFirst(warm ? 2 : 1))
            var trimmed = raw
            while let last = trimmed.unicodeScalars.last, punctuation.contains(last) { trimmed.unicodeScalars.removeLast() }
            if trimmed.lowercased() == "channel" { result.channel = true }
            else if trimmed.lowercased() == "here" { result.here = true }
            else if let id = userIDForName(raw) ?? userIDForName(trimmed) {
                ids.insert(id)
                if !warm { ordinary.insert(id) }
            }
        }
        // サーバーの上限は 200 件。
        result.userIds = Array(ids.sorted().prefix(200))
        if !result.channel && !result.here {
            result.warmUserIds = result.userIds.filter { !ordinary.contains($0) }
        }
        return result
    }
}
