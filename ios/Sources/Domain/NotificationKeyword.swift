import Foundation

struct NotificationKeyword: Equatable, Identifiable, Sendable {
    let word: String
    let inAppOnly: Bool

    // Swift の String は正規化した文字列を等しいとみなす。照合と削除にはサーバーと同じ原文を使う。
    var id: Data { Data(word.utf8) }
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.inAppOnly == rhs.inAppOnly
    }

    func issue(in entries: [NotificationKeyword]) -> String? {
        if entries.count >= 10 { return "登録できるキーワードは10件までです。" }
        guard (1...64).contains(word.unicodeScalars.count),
              !word.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
            return "キーワードを1〜64文字で入力してください。"
        }
        return entries.contains { $0.id == id } ? "このキーワードは登録済みです。" : nil
    }
}

enum NotificationKeywordChange: Sendable {
    case add(NotificationKeyword)
    case setDelivery(NotificationKeyword)
    case remove(String)
}

@MainActor
protocol NotificationKeywordClient {
    func notificationKeywords(_ change: NotificationKeywordChange?) async throws -> [NotificationKeyword]
}
