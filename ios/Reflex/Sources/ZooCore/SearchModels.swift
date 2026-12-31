import Foundation

@MainActor
public protocol GlobalSearchClient {
    func search(q: String, type: GlobalSearchKind, cursor: String?, limit: Int, filters: SearchRequestFilters) async throws -> SearchPage
}

public enum GlobalSearchKind: String, CaseIterable, Identifiable, Codable, Sendable {
    case all, messages, files

    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .all: "すべて"
        case .messages: "メッセージ"
        case .files: "ファイル"
        }
    }
    /// 省略するとメッセージだけが返るため、「すべて」も `all` を明示して送る。
    public var apiValue: String { rawValue }
}

public struct SearchAuthor: Codable, Hashable, Sendable {
    public let id: String?
    public let user_name: String?
    public let display_name: String?
    public let avatar_url: String?
    public let is_bot: Bool?

    public var name: String? {
        [display_name, user_name].compactMap { $0 }.first { !$0.isEmpty }
    }
}

public struct SearchItem: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let kind: String?
    public let channel_id: String
    public let channel_name: String?
    public let is_dm: Bool?
    public let parent_id: String?
    public let user_id: String?
    public let author: SearchAuthor?
    public let emojis: [String: DisplayEmoji]?
    public let snippet: String?
    public let created_at: String
    public let message_id: String?
    public let file_name: String?
    public let content_type: String?
    public let file_size: Int64?
    public let width: Int?
    public let height: Int?
    public let is_sensitive: Bool?

    public var isFile: Bool { kind == "file" || file_name != nil }
    /// メッセージとファイルで `id` が重なっても、一覧の行を区別する。
    public var rowID: String { (isFile ? "file-" : "message-") + id }
    public var destination: SearchDestination {
        SearchDestination(channelID: channel_id, messageID: isFile ? (message_id ?? id) : id, parentID: parent_id)
    }
}

/// 検索結果を開く先。返信は親のスレッドを開いて、その返信へ移動する。
public struct SearchDestination: Hashable, Sendable {
    public let channelID: String
    public let messageID: String
    public let parentID: String?

    public init(channelID: String, messageID: String, parentID: String?) {
        self.channelID = channelID
        self.messageID = messageID
        self.parentID = parentID
    }
}

public struct SearchPage: Codable, Sendable {
    public let items: [SearchItem]
    public let next_cursor: String?
    public let searched_until: String?
}

public enum GlobalSearchQuery {
    public static let maximumTerms = 5
    public static let maximumTermLength = 100

    public enum Failure: Error, Equatable {
        case tooManyTerms, termTooLong

        public var message: String {
            switch self {
            case .tooManyTerms: "検索できる語は \(GlobalSearchQuery.maximumTerms) 個までです。語を減らしてください。"
            case .termTooLong: "1 つの語は \(GlobalSearchQuery.maximumTermLength) 文字までです。語を短くしてください。"
            }
        }
    }

    /// サーバーと同じく、重複を除いた語の数と、Unicode スカラー数で数える。
    public static func validate(_ text: String) -> Result<String, Failure>? {
        var seen = Set<String>()
        let terms = text.split(whereSeparator: \.isWhitespace).map(String.init).filter { seen.insert($0.lowercased()).inserted }
        guard !terms.isEmpty else { return nil }
        if terms.count > maximumTerms { return .failure(.tooManyTerms) }
        if terms.contains(where: { $0.unicodeScalars.count > maximumTermLength }) { return .failure(.termTooLong) }
        return .success(terms.joined(separator: " "))
    }
}
