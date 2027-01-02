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
    /// `baseRev` は編集を開いた値の版（`base_rev`）。版が分からない（旧サーバー）ときは送らない。
    func requestBody(baseRev: Int64?) -> [String: JSONValue] {
        var body: [String: JSONValue] = [
            "status_text": .string(text), "status_emoji": .string(emoji),
            "status_expires_at": expiresAt.map { JSONValue.string($0.ISO8601Format()) } ?? JSONValue.null,
        ]
        if let baseRev { body["base_rev"] = .number(Double(baseRev)) }
        return body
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

    /// 本人のプロフィール（保存後の応答など）から、ステータスの 3 項目だけを読む。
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

/// 本人のプロフィール（`GET`・`PATCH /api/users/me/profile` の応答）のうち、ステータス・版・在席・手動の離席・通知の一時停止。
/// セッションで 1 回読み、本人のステータスと在席の共有処理（`PresenceStore`）で共有する。
struct OwnProfile: Decodable, Equatable, Sendable {
    var status: UserStatus
    /// `profile_rev`。保存のたびにサーバーが進める。返さない旧サーバーでは `nil`。
    var rev: Int64?
    /// サーバーが判定した今の在席。返さない旧サーバーでは `nil`。
    var presence: Presence?
    /// 手動の離席（`presence_override == "away"`）か。
    var manualAway: Bool
    /// 通知の一時停止の期限。止めていなければ `nil`。
    var dndUntil: Date?
    /// タイムゾーンの設定。返さない旧サーバーでは `nil`。保存しても版（`profile_rev`）は進まない。
    var timeZone: OwnTimeZone?

    private enum CodingKeys: String, CodingKey { case profile_rev, presence, presence_override, dnd_until, time_zone, time_zone_automatic }

    init(status: UserStatus, rev: Int64? = nil, presence: Presence? = nil, manualAway: Bool = false, dndUntil: Date? = nil,
         timeZone: OwnTimeZone? = nil) {
        self.status = status
        self.rev = rev
        self.presence = presence
        self.manualAway = manualAway
        self.dndUntil = dndUntil
        self.timeZone = timeZone
    }

    /// `now` の時点で表示するステータス。未設定・期限切れは `nil`（名簿の行の `Person.status(at:)` と同じ）。
    func status(at now: Date) -> UserStatus? {
        guard !status.isEmpty else { return nil }
        if let expiresAt = status.expiresAt, expiresAt <= now { return nil }
        return status
    }

    init(from decoder: any Decoder) throws {
        status = try UserStatus(from: decoder)
        let values = try decoder.container(keyedBy: CodingKeys.self)
        rev = Self.revision(values, .profile_rev)
        // 在席の項目を読めなくても、ステータスは使えるようにする（旧サーバーは返さない）。
        presence = (try? values.decodeIfPresent(String.self, forKey: .presence)).flatMap { Presence(rawValue: $0) }
        manualAway = (try? values.decodeIfPresent(String.self, forKey: .presence_override)) == "away"
        dndUntil = (try? values.decodeIfPresent(String.self, forKey: .dnd_until)).flatMap { UserStatus.parseExpiry($0) }
        // 自動かどうかが分からなければ（旧サーバー）、設定は分からないものとして扱う。
        if let automatic = try? values.decodeIfPresent(Bool.self, forKey: .time_zone_automatic) {
            let name = (try? values.decodeIfPresent(String.self, forKey: .time_zone)).flatMap { $0.isEmpty ? nil : $0 }
            timeZone = OwnTimeZone(name: name, automatic: automatic)
        }
    }

    /// `profile_rev` を読む。REST は数値、Electric（bigint）は文字列で返す。読めない値・ない列は `nil`。
    static func revision<Key: CodingKey>(_ values: KeyedDecodingContainer<Key>, _ key: Key) -> Int64? {
        if let number = try? values.decodeIfPresent(Int64.self, forKey: key) { return number }
        if let text = try? values.decodeIfPresent(String.self, forKey: key) { return Int64(text) }
        return nil
    }
}

/// 保存の前に別の端末などで本人のプロフィールが変わっていた（`base_rev` が古い）ため、サーバーが保存しなかった（409 `profile_conflict`）。
/// `profile` はサーバーの今の本人のプロフィール。
struct ProfileConflict: Error, Equatable, Sendable {
    static let code = "profile_conflict"
    /// 原因（別の端末の保存か、待つのをやめた自分の先の保存が届いていたか）も、更新の時期（編集を開く前に保存されて
    /// 名簿に届いていなかったこともある）も分からないので断定しない（全クライアントで同じ文言）。
    static let message = "保存されているプロフィールが、この編集で読み込んだものより新しくなっていました。現在の値を確かめて、もう一度保存してください。"
    let profile: OwnProfile

    private struct Body: Decodable {
        let error: String
        let profile: OwnProfile
    }

    /// 409 の本文から読む。`profile_conflict` でなければ `nil`。
    static func decode(_ data: Data) -> ProfileConflict? {
        guard let body = try? JSONDecoder().decode(Body.self, from: data), body.error == code else { return nil }
        return ProfileConflict(profile: body.profile)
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

    /// 本人の行のステータスと版を、`row` にそろえる。
    func applying(_ row: UserStatusRow) -> Person {
        var person = self
        person.status_text = row.text
        person.status_emoji = row.emoji
        person.status_expires_at = row.expiresAt
        person.profile_rev = row.rev
        return person
    }

    /// 名簿にいない相手の行のステータスを、読んだ相手のプロフィールにそろえる。表示名などは持っている行のまま。
    func applying(_ profile: MemberProfile) -> Person {
        var person = self
        person.status_text = profile.status_text
        person.status_emoji = profile.status_emoji
        person.status_expires_at = profile.status_expires_at
        return person
    }
}

/// 相手のプロフィール（`GET /api/users/{id}/profile`）のうち、メンバー詳細が使うステータスとタイムゾーンの項目。
/// 応答は id・user_name・display_name・avatar_url・ステータス・fields・guest_kind・presence・time_zone で、`is_bot` や `profile_rev` を
/// 持たない（`Person` では読めない）。ステータスの項目がなければ未設定として読む。名簿にいる相手は、タイムゾーンだけを使う。
struct MemberProfile: Decodable, Equatable, Sendable {
    let id: String
    var status_text = ""
    var status_emoji = ""
    var status_expires_at: String?
    /// 相手の IANA 名。未設定と、返さない旧サーバーは `nil`（現地時刻の行を出さない）。
    var time_zone: String?

    private enum CodingKeys: String, CodingKey { case id, status_text, status_emoji, status_expires_at, time_zone }

    init(id: String, status_text: String = "", status_emoji: String = "", status_expires_at: String? = nil, time_zone: String? = nil) {
        self.id = id
        self.status_text = status_text
        self.status_emoji = status_emoji
        self.status_expires_at = status_expires_at
        self.time_zone = time_zone
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        status_text = try values.decodeIfPresent(String.self, forKey: .status_text) ?? ""
        status_emoji = try values.decodeIfPresent(String.self, forKey: .status_emoji) ?? ""
        status_expires_at = try values.decodeIfPresent(String.self, forKey: .status_expires_at)
        // 読めない値でもステータスは使えるようにする。
        time_zone = (try? values.decodeIfPresent(String.self, forKey: .time_zone)).flatMap { $0.isEmpty ? nil : $0 }
    }
}

/// 本人の行のステータスの保存値（期限は受け取った表記のまま）と版。
struct UserStatusRow: Equatable, Sendable {
    let text: String
    let emoji: String
    let expiresAt: String?
    let rev: Int64?

    init(_ person: Person) {
        text = person.status_text
        emoji = person.status_emoji
        expiresAt = person.status_expires_at
        rev = person.profile_rev
    }

    init(_ profile: OwnProfile) {
        text = profile.status.text
        emoji = profile.status.emoji
        expiresAt = profile.status.expiresAt?.ISO8601Format()
        rev = profile.rev
    }
}

/// 本人のステータスの、サーバーで確認した値と、保存したがまだ名簿に届いていない値（Web・TUI・Android と同じ規則）。
/// どの保存が届いたかは、値の比較や取得の順番ではなく、サーバーの版（`profile_rev`）だけで決める。
/// - 届いた行の版が、これまでに受け入れた行の版より小さければ、古い行として使わない。
/// - 版が保存の応答の版以上の行は、その保存とそれより前の保存が届いた印として、それらを捨てる。
struct OwnStatusTracker: Equatable, Sendable {
    /// 最後に受け入れたサーバーの本人の行。
    private(set) var server: UserStatusRow?
    /// まだ名簿に届いていない保存（版の順）。
    private(set) var pending: [Save] = []

    /// 保存の応答の版と、保存した値。
    struct Save: Equatable, Sendable {
        let rev: Int64
        let row: UserStatusRow
    }

    /// 本人の値が分かっているか（サーバーの行を受け取ったか、保存したか）。分かるまで編集を開かない。
    var known: Bool { server != nil || !pending.isEmpty }

    /// 表示する本人の値。最後の保存がまだ届いていなければ、その値。
    var shown: UserStatusRow? { pending.last?.row ?? server }

    /// 分かっている最新の版。次の保存の `base_rev` に使う。
    var rev: Int64? {
        [pending.last?.rev, server?.rev].compactMap { $0 }.max()
    }

    /// 本人のプロフィール（取得・在席と通知の保存の応答・409）から届いた行を受け取る。受け入れた行より版が新しいときだけ使い、
    /// 同じ版なら名簿（Shape）の行を優先する。版のない応答（旧 API）は使わない（ステータスを古い値に戻さないため）。
    @discardableResult
    mutating func receiveProfile(_ row: UserStatusRow) -> Bool {
        guard let rev = row.rev else { return false }
        if let current = server?.rev, rev <= current { return false }
        return receive(row)
    }

    /// サーバーから届いた本人の行を受け取る。古い行（受け入れた版より小さい版、版のある行の後の版のない行）は使わず `false` を返す。
    @discardableResult
    mutating func receive(_ row: UserStatusRow) -> Bool {
        guard let rev = row.rev else {
            // 版を返さない旧サーバー。版の分かる行を受け取った後は、版のない行で戻さない。
            guard server?.rev == nil, pending.isEmpty else { return false }
            server = row
            return true
        }
        if let current = server?.rev, rev < current { return false }
        server = row
        pending.removeAll { $0.rev <= rev }
        return true
    }

    /// 保存の応答を受け取る。名簿に届く（応答の版以上の行が届く）まで、保存した値を表示する。
    mutating func saved(_ profile: OwnProfile) {
        let row = UserStatusRow(profile)
        guard let rev = profile.rev else {
            // 版を返さない旧サーバーでは、保存した値をそのままサーバーの値として扱う。
            server = row
            pending = []
            return
        }
        // 応答より先に、同じか新しい版の行が届いていたら、重ねる必要はない。
        if let current = server?.rev, current >= rev { return }
        pending.removeAll { $0.rev == rev }
        pending.append(Save(rev: rev, row: row))
        pending.sort { $0.rev < $1.rev }
    }
}

/// 保存に失敗したときに編集画面に示す文言。
enum UserStatusSaveMessage {
    static let failed = "保存できませんでした。もう一度お試しください。"
    static let pastExpiry = "期限が過ぎています。期限を選び直してください。"
    /// 期限（15 秒）までに応答がなかった。サーバーでは保存が確定しているかもしれない。
    static let timedOut = "保存の結果を確かめられませんでした。保存されているかもしれません。現在の値を確かめてから、もう一度お試しください。"

    /// 保存の失敗に示す文言。409 は、それまでの失敗（期限切れ・オフライン）によらず同じ文言にし、原因を断定しない。
    /// 認証切れは文言を出さずに再ログインへ進むので `nil`。
    static func text(for error: any Error) -> String? {
        if error is ProfileConflict { return ProfileConflict.message }
        if case ZooError.expiredSession = error { return nil }
        if UserStatus.isPastExpiryRejection(error) { return pastExpiry }
        if (error as? URLError)?.code == .timedOut { return timedOut }
        return failed
    }

    /// 解除を送って 409 になり、保存されている今の値も未設定だった（先の解除が届いていたなど）。
    static let alreadyCleared = "ステータスはすでに解除されています。"

    /// 409 で示す文言。`request` は送った値、`server` は 409 で返った今の値（表示する時点で期限を判定した値）。
    /// 解除を送り、今の値も未設定なら解除は済んでいるので、その旨を示す。それ以外は原因を断定しない共通の文言にする。
    static func conflictText(request: UserStatus, server: UserStatus?) -> String {
        request.isEmpty && server == nil ? alreadyCleared : ProfileConflict.message
    }
}

/// 編集画面の入力の初期値。`status` は表示する時点で期限を判定した値（未設定・期限切れは `nil`）。
struct UserStatusInput: Equatable, Sendable {
    let emoji: String
    let text: String
    let expiry: UserStatusExpiry

    init(_ status: UserStatus?) {
        emoji = status?.emoji ?? ""
        text = status?.text ?? ""
        expiry = status?.expiresAt == nil ? .never : .keep
    }

    /// 保存が 409 になった後の入力。解除（空の値）を送っていたときは空にし、解除前の入力を残さない
    /// （残すと、そのまま「保存」したときに解除する前の値を新しい版で保存し直してしまう）。通常の編集なら `nil`（入力を残す）。
    static func afterConflict(request: UserStatus) -> UserStatusInput? {
        request.isEmpty ? UserStatusInput(nil) : nil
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

    /// 選べる選択肢。「現在の期限を維持」は、維持する期限 `keep` がまだ来ていないときだけ出す（Web と同じ）。
    static func options(keep: Date?, now: Date) -> [UserStatusExpiry] {
        (keep.map { $0 > now } == true ? [.keep] : []) + [.minutes30, .hour1, .endOfDay, .custom, .never]
    }

    /// 実際に使う選択肢。編集中に維持する期限が来たら、「現在の期限を維持」は「30分後」にする（Web と同じ）。
    func effective(keep: Date?, now: Date) -> UserStatusExpiry {
        self == .keep && keep.map({ $0 > now }) != true ? .minutes30 : self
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
