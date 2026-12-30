import Foundation

/// 実効の在席。不明（未取得・通信失敗・この端末の送信停止）は `nil` で表し、ランプを出さない。
enum Presence: String, Equatable, Sendable {
    case active, away

    /// 読み上げに使う状態名。
    var label: String {
        switch self {
        case .active: "アクティブ"
        case .away: "離席中"
        }
    }
}

/// 在席を照会する相手。ゲストは、相手と共有するチャンネルも送る（サーバーが双方の所属を確かめる）。
struct PresenceTarget: Hashable, Sendable {
    let userID: String
    var channelID: String?
}

/// 認証を待つ間に 90 秒の期限が切れたので、heartbeat を送らなかった。
struct HeartbeatSkipped: Error {}

/// 本人の設定の操作の結果のメッセージ。後から始めた操作があれば、先の操作の結果では書き換えない
/// （「アクティブに変更」の送信を待つ間に「離席中に変更」を保存したら、先の操作の失敗を出さない）。
struct OperationMessage: Equatable, Sendable {
    private(set) var text: String?
    private var latest = 0

    /// 操作を始める。前のメッセージを消し、この操作の番号を返す。
    mutating func begin() -> Int {
        latest += 1
        text = nil
        return latest
    }

    /// 操作 `operation` の結果。より後の操作を始めていたら使わない。
    mutating func finish(_ operation: Int, _ message: String?) {
        guard operation == latest else { return }
        text = message
    }
}

/// heartbeat（`POST /api/presence/heartbeat`）の応答。`presence` は手動の離席中だけ away（ほかは active）、
/// `effective_presence` は書き込んだ時点の実効の在席（#1295）。行ロックを待つ間に短い延長が切れていれば、
/// `presence` が active のまま `effective_presence` だけが away になる（自動の離席）。
struct HeartbeatReply: Equatable, Sendable {
    var presence: Presence?
    /// 返さない旧サーバーでは `nil`。
    var effectivePresence: Presence?
    /// 要求を実際に送った時刻（認証（アクセストークンの更新）を待った後）。サーバーの延長はここから数えるので、
    /// 端末の 90 秒の期限もここから数える。分からなければ `nil`（送信を始めた時刻を使う）。
    var sentAt: Date?

    init(presence: Presence?, effectivePresence: Presence? = nil, sentAt: Date? = nil) {
        self.presence = presence
        self.effectivePresence = effectivePresence
        self.sentAt = sentAt
    }

    /// 本人のランプに出す在席。`effective_presence` がない旧サーバーでは `presence` を使う。
    var lamp: Presence? { effectivePresence ?? presence }
    /// 手動の離席か。`presence` だけで判定し、`effective_presence` の away（自動の離席）では手動にしない。
    var manualAway: Bool? { presence.map { $0 == .away } }
}

/// 本人の在席・手動の離席・通知の一時停止。手動の離席は全端末に優先する。
struct OwnPresence: Equatable, Sendable {
    /// 実効の在席（heartbeat の応答か本人のプロフィールから）。この端末の送信が止まったら不明にする。
    var presence: Presence?
    /// 手動で離席にしているか（`presence_override` が `away`）。未取得は `nil`。
    var manualAway: Bool?
    /// 通知を止めている期限。止めていなければ `nil`。
    var dndUntil: Date?
    /// 本人のプロフィール（取得か保存の応答）を受け取ったか。受け取るまで通知の状態は分からない
    /// （heartbeat の応答は手動の離席を伝えるが、通知の一時停止は伝えない）。
    var profileKnown = false

    /// 通知の状態。本人のプロフィールを受け取るまでは不明。
    var notifications: NotificationState {
        guard profileKnown else { return .unknown }
        return dndUntil.map(NotificationState.paused) ?? .on
    }

    /// ランプに出す在席。手動の離席中は、送信が止まっても離席のまま示す。
    var shown: Presence? { manualAway == true ? .away : presence }
}

/// 本人メニューに出す通知の状態。
enum NotificationState: Equatable, Sendable {
    /// 本人のプロフィールを取得中・取得失敗（ほかの端末で止めているかもしれない）。
    case unknown
    case on
    /// この日時まで止めている。
    case paused(Date)

    /// 止めている期限。止めていない・不明なら `nil`。
    var pausedUntil: Date? {
        if case .paused(let until) = self { return until }
        return nil
    }

    /// 画面と読み上げに出す値。
    func label(now: Date) -> String {
        switch self {
        case .unknown: "確認中…"
        case .on: "オン"
        case .paused(let until): "オフ、\(UserStatusFormat.until(until, now: now))"
        }
    }
}

/// 通知の一時停止の長さ（Web・TUI と同じ 30 分・1 時間・2 時間）。
enum NotificationPause: Int, CaseIterable, Identifiable, Sendable {
    case minutes30 = 30, hour1 = 60, hours2 = 120

    var id: Int { rawValue }

    var label: String {
        switch self {
        case .minutes30: "30分"
        case .hour1: "1時間"
        case .hours2: "2時間"
        }
    }

    func until(_ now: Date) -> Date { now.addingTimeInterval(TimeInterval(rawValue * 60)) }
}

/// 自分の heartbeat の送信判定（docs/user-status.md の「自分の在席を更新する条件」）。
/// 時刻は壁時計（スリープ中も進む）で数え、時計が戻ったときは経過 0 とみなす。
struct HeartbeatSchedule: Equatable, Sendable {
    /// 最終操作からこの時間が過ぎたら、次の操作まで送らない。
    static let idleLimit: TimeInterval = 60 * 60
    /// 送信の間隔。
    static let interval: TimeInterval = 30
    /// サーバーが 1 回の heartbeat で在席を延ばす長さ。最後の成功からこれを過ぎたら
    /// （OS による停止やスリープの後）、次の操作まで送信を再開しない。
    static let lease: TimeInterval = 90

    private(set) var lastInput: Date?
    private(set) var lastAttempt: Date?
    private(set) var lastSuccess: Date?
    /// まだ成功していない間の、最初の送信の時刻。成功がないまま 90 秒を過ぎたときも、次の操作まで止める基準にする。
    private(set) var firstAttempt: Date?
    private(set) var inFlight = false
    /// 無操作 60 分か、最後の成功から 90 秒を過ぎて止めた。次の操作で再開する。
    private(set) var halted = false
    /// 間隔を待たずに送る（「アクティブに変更」の直後）。送信中なら、その完了後に送る。
    private(set) var forced = false
    /// 予約した即時送信の、最も新しい要求の時刻。送るかは、送る時刻ではなくこの時刻で判定する
    /// （送信中の要求を待つ間に 90 秒を過ぎても、本人の操作から頼んだ送信は送る）。
    private(set) var forcedAt: Date?
    /// 送信中のものが即時送信（本人の操作から頼んだ送信）か。認証を待つ間に前の成功から 90 秒を過ぎても送る。
    private(set) var sendingForced = false
    /// 送信中に期限の後の操作で数え直した時刻。その送信中の要求がそれより前に送った成功は、期限と間隔に使わない
    /// （数え直す前から送信中だった古い送信の成功で、その操作から始めた送信を止めない）。送信が終わるか取り消したら消す
    /// （残すと、時計が戻った後の新しい送信の成功まで捨ててしまう）。
    private(set) var restartedAt: Date?

    private static func elapsed(_ since: Date, _ now: Date) -> TimeInterval { max(0, now.timeIntervalSince(since)) }

    /// 送信を止めている、または次の判定で止める状態か。
    func lapsed(at now: Date) -> Bool {
        halted || expired(at: now)
    }

    /// 止めたかどうかによらず、`now` の時点で無操作 60 分か 90 秒の期限を過ぎているか。
    private func expired(at now: Date) -> Bool {
        idle(at: now) || leaseExpired(at: now)
    }

    /// 最後の操作から無操作 60 分を過ぎたか（操作がなければ `true`）。即時送信でも、今の時刻で判定する。
    private func idle(at now: Date) -> Bool {
        guard let lastInput else { return true }
        return Self.elapsed(lastInput, now) >= Self.idleLimit
    }

    /// 最後の成功（まだなければ最初の送信）から 90 秒を過ぎたか。即時送信は、頼んだ時刻で判定する。
    private func leaseExpired(at now: Date) -> Bool {
        guard let lastInput else { return true }
        // 最後の成功（まだなければ最初の送信）から 90 秒を過ぎたら止める。期限の切れた後に操作していれば、
        // その操作から送り直せる（遅れて届いた古い送信の成功で止めない）。
        guard let anchor = lastSuccess ?? firstAttempt, lastInput <= anchor.addingTimeInterval(Self.lease) else { return false }
        return Self.elapsed(anchor, now) > Self.lease
    }

    /// 本人の操作（アプリを開く・タップ・キー入力）。止めていた（止めるはずだった）なら数え直し、
    /// 間隔を待たずに送れるようにして `true` を返す。
    mutating func input(at now: Date) -> Bool {
        let lapsed = lapsed(at: now)
        if lapsed {
            halted = false
            lastAttempt = nil
            lastSuccess = nil
            firstAttempt = nil
            restartedAt = inFlight ? now : nil
            // この操作から始める送信は、本人の操作から頼んだ送信として扱う（前の成功からの 90 秒では止めない）。
            forced = true
            forcedAt = now
        }
        // その場で起きた操作なので、時計が戻った後でも今の時刻で記録する（無操作 60 分をそこから数える）。
        lastInput = now
        return lapsed
    }

    /// 「アクティブに変更」の保存の応答の後: 操作は押したときに記録済みなので数え直さず、まだ止まっていなければ、
    /// 間隔を待たずに送る予約だけをする。期限はこの要求の時刻で判定し（送信中なら、その完了後に送る時刻ではない）、
    /// 止まっていた（保存を待つ間に期限が切れていた）ら予約せず `false` を返す。予約が重なったら、最も新しい要求の時刻を使う。
    /// 送信中の要求を待った後に頼む場合（`now` はその前の時刻）、待つ間に期限で止めていても、要求の時点で切れていなければ予約する。
    /// `overridingHalt` は、送信中の要求を待った後に頼む場合だけ真にする（頼んだ時点では止まっていなかった）。
    mutating func forceIfRunning(at now: Date, overridingHalt: Bool = false) -> Bool {
        guard lastInput != nil, overridingHalt || !halted, !expired(at: now) else { return false }
        halted = false
        forced = true
        forcedAt = max(forcedAt ?? now, now)
        return true
    }

    /// 送るなら無操作 60 分までの残り秒数（1...3600）を返し、送信中にする。
    mutating func start(at now: Date) -> Int? {
        guard !inFlight, let lastInput else { return nil }
        // 即時送信は、要求の時刻で期限を判定する（送信中の要求を待つ間に期限が切れても送る）。
        // 定期の送信は今の時刻で判定し、期限の後に操作していなければ送らない。
        // 無操作 60 分は、即時送信でも今の時刻で判定する（中断から長く経って背面で再開しても送らない）。
        let stop = forced ? halted || idle(at: now) || leaseExpired(at: forcedAt ?? now) : lapsed(at: now)
        if stop {
            halted = true
            forced = false
            forcedAt = nil
        }
        if halted { return nil }
        if !forced, let lastAttempt, now >= lastAttempt, now.timeIntervalSince(lastAttempt) < Self.interval { return nil }
        let left = Self.remaining(after: lastInput, at: now)
        sendingForced = forced
        forced = false
        forcedAt = nil
        inFlight = true
        lastAttempt = now
        if lastSuccess == nil, firstAttempt == nil { firstAttempt = now }
        return left
    }

    /// 無操作 60 分までの残り秒数（1...3600）。
    private static func remaining(after lastInput: Date, at now: Date) -> Int {
        let left = (idleLimit - elapsed(lastInput, now)).rounded(.up)
        return Int(min(idleLimit, max(1, left)))
    }

    /// 回線の切断: 送信中の結果を待たず（応答は捨てる）、「アクティブに変更」の即時送信の予約も取り消す。
    /// 最後の操作・最初の送信・確認済みの送信の時刻は保ち、回線が戻ったらそれらで送るかを判定する。
    mutating func abort() {
        inFlight = false
        restartedAt = nil
        forced = false
        forcedAt = nil
    }

    /// 送る直前（認証を待った後）に、まだ送ってよいか。定期の送信は、待つ間に 90 秒の期限が切れていたら送らない。
    /// 即時送信（本人の操作から頼んだ送信）は、前の成功からの 90 秒では止めないが、無操作 60 分を過ぎていたら送らない。
    func mayStillSend(at now: Date) -> Bool {
        sendingForced ? !idle(at: now) : !lapsed(at: now)
    }

    /// 送る直前（認証を待った後）の、送る無操作 60 分までの残り秒数（1...3600）。送らないなら `nil`。
    /// 待つ間に本人が操作していれば、その操作から数え直す（送信を始めた時刻の小さな残りで、サーバーの延長を縮めない）。
    func remainingBeforeSend(at now: Date) -> Int? {
        guard mayStillSend(at: now), let lastInput else { return nil }
        return Self.remaining(after: lastInput, at: now)
    }

    /// 送信の結果。`sentAt` は実際に送った時刻（送らなかったら送信を始めた時刻）。成功の時刻は送った時刻にする（サーバーの期限は受信時から数える）。
    /// 認証を待ってから送ったなら、成功でも失敗でも、次の定期の送信はその時刻から 30 秒で数える（送信を始めた時刻からではない）。
    /// 期限の後の操作で数え直す前に送った成功は使わない。頼んだ即時送信より後に実際に送った成功なら、その即時送信は送らない
    /// （その操作の後に送れているため）。
    mutating func finish(sentAt: Date, ok: Bool) {
        inFlight = false
        let restart = restartedAt
        restartedAt = nil
        if let restart, sentAt < restart { return }
        if lastAttempt.map({ sentAt > $0 }) ?? true { lastAttempt = sentAt }
        guard ok else { return }
        lastSuccess = max(lastSuccess ?? sentAt, sentAt)
        if forced, let forcedAt, sentAt >= forcedAt {
            forced = false
            self.forcedAt = nil
        }
    }

    /// 次に `start` を試す時刻。送信中・停止中は `nil`（応答か次の操作で試し直す）。
    func nextAttempt(after now: Date) -> Date? {
        guard !inFlight, !halted, lastInput != nil else { return nil }
        guard !forced, let lastAttempt, lastAttempt <= now else { return now }
        return lastAttempt.addingTimeInterval(Self.interval)
    }
}

/// 表示中の相手の在席の一括照会の予定（docs/user-status.md の「相手の在席を照会する条件」）。
struct PresenceQuerySchedule: Equatable, Sendable {
    static let interval: TimeInterval = 30
    /// 対象が変わったときの追加の照会は、この間隔に 1 回まで。
    static let changeGap: TimeInterval = 5
    /// 失敗したときに延ばす間隔の上限。
    static let maxDelay: TimeInterval = 5 * 60
    /// 1 回の照会の対象の上限（サーバーと同じ）。
    static let limit = 100

    /// 最後に照会した対象。
    private(set) var asked: Set<PresenceTarget> = []
    private(set) var inFlight = false
    private(set) var next: Date?
    private(set) var delay: TimeInterval = interval
    private(set) var lastStart: Date?
    private(set) var sequence = 0

    /// 次に照会する時刻。照会中か対象がなければ `nil`。失敗で間隔を延ばしている間は、対象が増えても待つ。
    /// どの場合も（取り消した照会の後・復帰の直後を含む）、前回の照会の開始から 5 秒は空ける。
    func due(for targets: [PresenceTarget]) -> Date? {
        guard !inFlight, !targets.isEmpty else { return nil }
        let earliest = lastStart.map { $0.addingTimeInterval(Self.changeGap) } ?? .distantPast
        var at = next ?? .distantPast
        if delay == Self.interval, targets.contains(where: { !asked.contains($0) }) {
            at = min(at, earliest)
        }
        return max(at, earliest)
    }

    /// 照会するなら番号を返し、照会中にする。
    mutating func start(at now: Date, targets: [PresenceTarget]) -> Int? {
        guard let due = due(for: targets), now >= due else { return nil }
        inFlight = true
        lastStart = now
        sequence += 1
        asked = Set(targets)
        return sequence
    }

    /// 照会の結果。古い番号の結果は捨てて `false` を返す。失敗したら間隔を倍にする（5 分まで）。
    mutating func finish(at now: Date, sequence: Int, ok: Bool) -> Bool {
        guard sequence == self.sequence, inFlight else { return false }
        inFlight = false
        delay = ok ? Self.interval : min(Self.maxDelay, delay * 2)
        next = now.addingTimeInterval(delay)
        return true
    }

    /// 照会を取り消す（非表示・切断）。進行中の照会の応答は捨て、失敗には数えない。
    mutating func abort() {
        guard inFlight else { return }
        inFlight = false
        sequence += 1
        asked = []
    }

    /// 照会済みとして扱う（追加の照会をせず、次の定期の照会で読む）。表示中のチャンネルがすべて相手を省いたときに、
    /// 次に試すチャンネルに使う。
    mutating func assumeAsked(_ target: PresenceTarget) {
        asked.insert(target)
    }

    /// 表示が外れた相手を照会済みの対象から外す。再び表示したら、追加の照会（前回の開始から 5 秒後）で読み直す。
    mutating func forget(_ userID: String) {
        asked = asked.filter { $0.userID != userID }
    }

    /// 回線が戻った。失敗で延ばした待ちも打ち切り、前回の照会から 5 秒の間隔を守って直ちに読み直す。
    mutating func reconnected() {
        delay = Self.interval
        next = nil
    }

    /// 前面に戻ったら、待たずに読み直す。失敗で延ばした間隔は保つ。前回の照会から 5 秒の間隔は `due` が守る
    /// （回線の復帰の直後や、取り消した照会の直後に前面へ戻っても、続けて照会しない）。
    mutating func wake() {
        if delay == Self.interval { next = nil }
    }
}
