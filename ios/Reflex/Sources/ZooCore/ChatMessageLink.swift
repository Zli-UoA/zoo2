import Foundation

public enum MessageLink {
    public struct Target: Hashable, Sendable {
        public let channelID: String
        public let messageID: String?
        public let threadID: String?
        public var invalid: Bool

        public init(channelID: String, messageID: String?, threadID: String?, invalid: Bool = false) {
            self.channelID = channelID
            self.messageID = messageID
            self.threadID = threadID
            self.invalid = invalid
        }
    }

    public static func url(serverURL: String, channelID: String, messageID: String? = nil, threadID: String? = nil) -> URL? {
        guard var parts = URLComponents(string: serverURL), ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
              parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
              validID(channelID),
              [messageID, threadID].compactMap({ $0 }).allSatisfy({ validID($0) }) else { return nil }
        parts.path = "/channels/" + channelID
        let query = [threadID.map { URLQueryItem(name: "thread", value: $0) }, messageID.map { URLQueryItem(name: "message", value: $0) }].compactMap { $0 }
        parts.queryItems = query.isEmpty ? nil : query
        parts.fragment = nil
        return parts.url
    }
    public static func target(_ url: URL, serverURL: String) -> Target? {
        guard let server = URL(string: serverURL), url.scheme?.lowercased() == server.scheme?.lowercased(),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.user == nil, url.password == nil,
              url.host?.lowercased() == server.host?.lowercased(),
              (url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)) == (server.port ?? (server.scheme?.lowercased() == "https" ? 443 : 80)) else { return nil }
        let path = url.pathComponents
        guard path.count == 3, path[1] == "channels", validID(path[2]) else { return nil }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func id(_ key: String) -> String? {
            guard var value = query.first(where: { $0.name == key })?.value else { return nil }
            // Web のルーターが数値に見える ID を JSON 文字列として保存したリンクにも対応する。
            if value.hasPrefix("\""), value.hasSuffix("\"") {
                value = String(value.dropFirst().dropLast())
            }
            return validID(value) ? value : nil
        }
        let invalid = ["message", "thread"].contains { key in query.contains { $0.name == key } && id(key) == nil }
        return Target(channelID: path[2], messageID: id("message"), threadID: id("thread"), invalid: invalid)
    }

    public static func validID(_ value: String) -> Bool {
        switch value.utf8.count {
        case 32:
            return value.utf8.allSatisfy { (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }
        case 36: return UUID(uuidString: value) != nil
        case 38 where value.hasPrefix("{") && value.hasSuffix("}"):
            return UUID(uuidString: String(value.dropFirst().dropLast())) != nil
        case 45 where value.prefix(9).lowercased() == "urn:uuid:":
            return UUID(uuidString: String(value.dropFirst(9))) != nil
        default: return false
        }
    }

    public static func forwardContent(url: URL, comment: String) -> String {
        let extra = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        return extra.isEmpty ? url.absoluteString : url.absoluteString + "\n" + extra
    }
}
