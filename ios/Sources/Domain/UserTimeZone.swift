import Foundation

/// 本人のタイムゾーンの設定（`GET`・`PATCH /api/users/me/profile` の `time_zone`・`time_zone_automatic`）。
/// タイムゾーンと現地時刻は zoo の全員に公開する（docs/user-status.md「タイムゾーンの API」）。
struct OwnTimeZone: Equatable, Sendable {
    /// 保存されている IANA 名（tzdb の綴り）。未設定は `nil`。
    var name: String?
    /// 自動（端末のタイムゾーンに合わせる）か。行がなければサーバーは `true` を返す。
    var automatic: Bool
}

/// 端末が検出したタイムゾーンの扱い（Web の `zoneAction` と同じ規則）。
enum TimeZoneDetection: Equatable, Sendable {
    /// 送る。
    case send
    /// 送らずに、この端末の前回の検出値として覚える（アカウントの値がすでに同じ）。
    case keep
    /// 何もしない。
    case skip

    /// `detected` は端末の今のタイムゾーン、`last` はこの端末がこのアカウントで前回検出した値、`zone` は今の設定。
    /// 手動の間は端末に従わない。送るのは、この端末の検出値が前回から変わったときだけにし、
    /// 動いていない端末が、ほかの端末が後から送った値を取り戻さないようにする。アカウントに値がないのに前回と同じなのは、
    /// その値が 400 で拒否されたときだけなので、端末の値が変わるまで送らない（アプリを起動し直しても）。
    static func action(detected: String, last: String?, zone: OwnTimeZone) -> TimeZoneDetection {
        guard zone.automatic else { return .skip }
        if detected == last { return .skip }
        // この端末で初めての検出がアカウントの値と同じなら覚えるだけにする。前回から変わった検出は、表示中の値と同じでも送る
        // （タイムゾーンだけの保存は版を進めないので、表示中の値の後に別の端末が保存したかもしれない。同じ値ならサーバーは書かない）。
        return last == nil && detected == zone.name ? .keep : .send
    }
}

/// この端末がアカウントごとに覚えている、前回検出してサーバーと合わせたタイムゾーン（端末の外へは出さない）。
struct DetectedTimeZoneMemory {
    let defaults: UserDefaults?
    let key: String

    init(server: String, userID: String, defaults: UserDefaults?) {
        self.defaults = defaults
        key = "zoo.time-zone.detected.\(server).\(userID)"
    }

    var value: String? {
        get { defaults?.string(forKey: key) }
        nonmutating set { defaults?.set(newValue, forKey: key) }
    }
}

/// 相手の現地時刻の表示（「日本標準時 14:05（Asia/Tokyo、UTC+09:00）」）。
struct LocalTimeText: Equatable, Sendable {
    /// タイムゾーンの地域名（日本標準時、アメリカ太平洋時間）。分からなければ空。
    let place: String
    /// 相手の時刻。閲覧者と日付が違えば日付と曜日も添える。
    let time: String
    /// `UTC+09:00`、`UTC-03:30`、`UTC+00:00`。
    let offset: String
    let zone: String

    var text: String {
        let head = place.isEmpty ? time : "\(place) \(time)"
        return "\(head)（\(zone)、\(offset)）"
    }

    /// `now` の時点の `zone` の時刻。夏時間、日付変更線、+05:45 のような時差は、端末の tzdb のその瞬間の値で求める。
    /// 端末が解釈できない名前は `nil`（識別子だけを示す）。`viewer` は閲覧者の端末のタイムゾーン。
    init?(now: Date, zone: String, viewer: TimeZone = .autoupdatingCurrent, locale: Locale = Locale(identifier: "ja_JP")) {
        guard let target = TimeZone(identifier: zone) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = target
        let there = calendar.dateComponents([.year, .month, .day], from: now)
        calendar.timeZone = viewer
        let here = calendar.dateComponents([.year, .month, .day], from: now)
        let formatter = DateFormatter()
        formatter.locale = locale
        // 日付の比較と同じグレゴリオ暦で書く（端末の暦によらない）。
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = target
        formatter.setLocalizedDateFormatFromTemplate(there == here ? "HHmm" : "MMMdEEEHHmm")
        time = formatter.string(from: now)
        place = target.localizedName(for: .generic, locale: locale) ?? ""
        offset = Self.offset(seconds: target.secondsFromGMT(for: now))
        self.zone = zone
    }

    static func offset(seconds: Int) -> String {
        let minutes = abs(seconds) / 60
        return String(format: "UTC%@%02d:%02d", seconds < 0 ? "-" : "+", minutes / 60, minutes % 60)
    }
}

/// タイムゾーンの公開と保存の文言（Web の `userStatus.public`・`zoneApplied`・`zoneSaveFailed`・`zoneInvalid` と同じ）。
enum UserTimeZoneText {
    static let publicNotice = "タイムゾーンと現地時刻は zoo の全員に表示され、住んでいる地域を推測できます。自動で設定すると端末のタイムゾーンを使い、位置情報は使いません。"
    static func applied(_ zone: String) -> String {
        "タイムゾーンを \(zone) に設定しました。タイムゾーンと現地時刻は zoo の全員に表示され、地域を推測できます。設定の「アカウントとプロフィール」で変更できます。"
    }
    static let saveFailed = "タイムゾーンを保存できませんでした。もう一度お試しください。"
    static let invalid = "このタイムゾーンはサーバーで使えません。別のタイムゾーンを選んでください。"
}
