import Foundation

/// 利用者のステータス（絵文字・本文・解除期限）。期限を過ぎた値は、サーバーが片付ける前でも空として扱う。
struct UserStatus: Equatable, Sendable {
    /// 本文と絵文字の、それぞれの上限（Unicode スカラー数。サーバーと同じ）。
    static let maximumLength = 100
    static let empty = UserStatus(emoji: "", text: "", expiresAt: nil)

    var emoji: String
    var text: String
    var expiresAt: Date?

    var isEmpty: Bool { emoji.isEmpty && text.isEmpty }

    /// `PATCH /api/users/me/profile` の本文。3 つの値を毎回そろえて送る（解除は空文字と `null`）。
    var requestBody: [String: JSONValue] {
        ["status_text": .string(text), "status_emoji": .string(emoji),
         "status_expires_at": expiresAt.map { JSONValue.string($0.ISO8601Format()) } ?? JSONValue.null]
    }

    /// 保存できる本文か（上限と NUL）。期限の判定は `UserStatusExpiry` が行う。
    static func isValid(text: String, emoji: String) -> Bool {
        text.unicodeScalars.count <= maximumLength && emoji.unicodeScalars.count <= maximumLength
            && !text.contains("\0") && !emoji.contains("\0")
    }

    /// 保存がサーバーに届くまでに期限が過ぎて、拒否されたか（`PATCH /api/users/me/profile` の 400）。
    static func isPastExpiryRejection(_ error: any Error) -> Bool {
        if case ZooError.rejected(400, "Status expiry must be in the future") = error { return true }
        return false
    }

    /// Electric（PostgreSQL の timestamptz）は「2026-12-27 03:15:00+00」のように時差を時だけで返すため、分を補って読む。
    static func parseExpiry(_ raw: String) -> Date? {
        var value = raw.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else { return nil }
        let tail = value.suffix(3)
        if value.count > 19, let sign = tail.first, sign == "+" || sign == "-",
           tail.dropFirst().allSatisfy({ $0.isASCII && $0.isNumber }) {
            value += ":00"
        }
        return ZooDate.parse(value)
    }
}

extension UserStatus: Decodable {
    private enum CodingKeys: String, CodingKey { case status_text, status_emoji, status_expires_at }

    /// 保存後の応答（本人のプロフィール）から、ステータスの 3 項目だけを読む。
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        text = try values.decodeIfPresent(String.self, forKey: .status_text) ?? ""
        emoji = try values.decodeIfPresent(String.self, forKey: .status_emoji) ?? ""
        let raw = try values.decodeIfPresent(String.self, forKey: .status_expires_at)
        if let raw {
            guard let date = Self.parseExpiry(raw) else {
                throw DecodingError.dataCorruptedError(forKey: .status_expires_at, in: values, debugDescription: "ステータスの期限を読み取れません。")
            }
            expiresAt = date
        } else {
            expiresAt = nil
        }
    }
}

extension Person {
    /// ステータスの解除期限。無期限は `nil`。
    var statusExpiresAt: Date? { status_expires_at.flatMap(UserStatus.parseExpiry) }

    /// `now` の時点で表示するステータス。未設定・期限切れ（読めない期限を含む）は `nil`。
    func status(at now: Date) -> UserStatus? {
        guard !status_text.isEmpty || !status_emoji.isEmpty else { return nil }
        var expiresAt: Date?
        if let raw = status_expires_at, !raw.isEmpty {
            guard let date = UserStatus.parseExpiry(raw), date > now else { return nil }
            expiresAt = date
        }
        return UserStatus(emoji: status_emoji, text: status_text, expiresAt: expiresAt)
    }

    /// 保存したステータスを、名簿の同期を待たずに本人の行へ反映する。
    func applying(_ status: UserStatus) -> Person {
        var person = self
        person.status_text = status.text
        person.status_emoji = status.emoji
        person.status_expires_at = status.expiresAt?.ISO8601Format()
        return person
    }

    /// サーバーから届いた本人の行のステータスにそろえる。
    func applying(_ row: UserStatusRow) -> Person {
        var person = self
        person.status_text = row.text
        person.status_emoji = row.emoji
        person.status_expires_at = row.expiresAt
        return person
    }
}

/// 名簿の行にあるステータスの保存値（期限は受け取った表記のまま）。届いた行が変わったかの比較に使う。
struct UserStatusRow: Equatable, Sendable {
    let text: String
    let emoji: String
    let expiresAt: String?

    init(_ person: Person) {
        text = person.status_text
        emoji = person.status_emoji
        expiresAt = person.status_expires_at
    }

    /// 保存した値と同じか。期限は表記（Electric の「+00」、REST の ISO 8601 など）によらず日時で比べる。
    func matches(_ status: UserStatus) -> Bool {
        guard text == status.text, emoji == status.emoji else { return false }
        if text.isEmpty, emoji.isEmpty { return true }
        let raw = expiresAt?.isEmpty == false ? expiresAt : nil
        switch (raw, status.expiresAt) {
        case (nil, nil): return true
        case let (raw?, date?): return UserStatus.parseExpiry(raw).map { abs($0.timeIntervalSince(date)) < 0.001 } ?? false
        default: return false
        }
    }
}

/// 保存したが、サーバーの本人の行にまだ届いていないステータス（保存順）と、最初の保存の前に届いていた本人の行。
/// Web の `settleSaved` と同じ規則で、届いた本人の行に合わせて捨てる。
struct OwnStatusOverlay: Equatable, Sendable {
    private(set) var before: UserStatusRow?
    private(set) var saved: [UserStatus]

    init(before: UserStatusRow?, saved: UserStatus) {
        self.before = before
        self.saved = [saved]
    }

    /// 本人の行に重ねる値（最後に保存した値）。
    var latest: UserStatus { saved[saved.count - 1] }

    /// 続けて保存した値を加える。
    mutating func append(_ status: UserStatus) {
        saved.append(status)
    }

    /// 本人の行が届いた後に残す状態。保存した値のどれかと同じ行なら、その値と前の値を捨てて後の値を残す
    /// （A→B→C と続けて保存して B が届いたら C を残す）。最後の値が届くか、保存前の行ともどの値とも違う行
    /// （別の端末の変更や期限切れの削除）が届いたら、すべて捨てて `nil` を返す。保存前の行のままなら、そのまま残す。
    func settled(by row: UserStatusRow) -> OwnStatusOverlay? {
        guard let reached = saved.lastIndex(where: { row.matches($0) }) else {
            return row == before ? self : nil
        }
        let rest = Array(saved[(reached + 1)...])
        guard let first = rest.first else { return nil }
        var next = OwnStatusOverlay(before: row, saved: first)
        next.saved = rest
        return next
    }
}

/// ステータスの解除期限の選択肢。Web の `userStatus.expiry` と同じ並び。
enum UserStatusExpiry: Hashable, Sendable {
    case keep, minutes30, hour1, endOfDay, custom, never

    var label: String {
        switch self {
        case .keep: "現在の期限を維持"
        case .minutes30: "30分後"
        case .hour1: "1時間後"
        case .endOfDay: "今日の終わり"
        case .custom: "日時を指定"
        case .never: "自動で解除しない"
        }
    }

    /// 選択肢から期限を求める。`current` は保存済みの期限、`custom` は日時指定の値。
    func date(now: Date, current: Date?, custom: Date, calendar: Calendar = .autoupdatingCurrent) -> Date? {
        switch self {
        case .keep: current
        case .minutes30: now.addingTimeInterval(30 * 60)
        case .hour1: now.addingTimeInterval(60 * 60)
        case .endOfDay: calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now))
        case .custom: custom
        case .never: nil
        }
    }
}
