import Foundation
import Observation

/// 本人のタイムゾーンの保存（docs/user-status.md「タイムゾーンの API」）。
@MainActor
protocol TimeZoneClient: Sendable {
    /// `PATCH /api/users/me/profile` に `time_zone` を送り、保存後の本人のプロフィールを返す。`automatic` が `nil` なら端末の検出で、
    /// サーバーは自動のときだけ反映する（手動なら何も書かずに今の値を返す）。`automatic` を添えると、モードと名前を一緒に保存する。
    /// 版（`profile_rev`）は進まないので `base_rev` は送らない。15 秒で応答がなければ `URLError(.timedOut)` で失敗にする。
    func updateTimeZone(_ name: String, automatic: Bool?) async throws -> OwnProfile
}

extension TimeZoneClient {
    static func timeZoneBody(_ name: String, automatic: Bool?) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["time_zone": .string(name)]
        if let automatic { body["time_zone_automatic"] = .bool(automatic) }
        return body
    }
}

extension NativeChatClient {
    func updateTimeZone(_ name: String, automatic: Bool?) async throws -> OwnProfile {
        let data = try await presenceRequest("api/users/me/profile", method: "PATCH", body: Self.timeZoneBody(name, automatic: automatic))
        return try JSONDecoder().decode(OwnProfile.self, from: data)
    }
}

/// 本人のタイムゾーンの設定と、端末のタイムゾーンの自動送信。アカウント（`WorkspaceStore`）ごとに 1 つだけ持ち、
/// サインアウト・アカウント切替で止める。
///
/// - 設定は本人のプロフィール（`WorkspaceStore` の 1 回の取得と、保存の応答・409）から受け取る。取得の通信は増やさない。
/// - 自動の間は、前面に来たときと端末のタイムゾーンの変更（`NSSystemTimeZoneDidChange`）で `TimeZone.autoupdatingCurrent` を読み直し、
///   この端末がこのアカウントで前回検出した値から変わったときだけ送る（位置情報や IP からは推定しない）。
/// - 送信に失敗したら、60 秒後に 1 回だけ送り直す（バックグラウンドの間は送らず、前面に戻ったときに確かめる）。
///   サーバーが名前を拒否した（400）なら、端末の設定が変わるまで送らない。
@Observable @MainActor
final class TimeZoneStore {
    /// 本人の設定。本人のプロフィールを読むまでと、返さない旧サーバーでは `nil`（設定画面に出さない）。
    private(set) var setting: OwnTimeZone?
    /// 端末の今のタイムゾーン（IANA 名）。
    private(set) var detected: String
    /// 設定画面の切り替え・選択を保存中か。応答まで次の操作を受け付けない。
    private(set) var saving = false
    /// 設定画面の保存の失敗。
    var error: String?
    /// アカウントに値がなかったところへ、この端末の値を自動で設定した（全員に公開されることを伝える）。
    var notice: String?
    /// 本人のプロフィールを読めていない間（`setting` が `nil`）に、最後の取得が失敗したか。設定画面は失敗と再試行を示す。
    private(set) var readFailedBeforeKnown = false
    /// サーバーがタイムゾーンを返さない（旧サーバー）。設定画面に行を出さない。
    private(set) var unsupported = false

    /// 設定画面のタイムゾーンの行の状態。読み込み中・失敗（再試行できる）・設定が分かった・旧サーバー（行を出さない）を分ける。
    enum ReadState: Equatable { case loading, failed, known, unsupported }
    var readState: ReadState {
        if setting != nil { return .known }
        if unsupported { return .unsupported }
        return readFailedBeforeKnown ? .failed : .loading
    }
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    /// 保存の応答を待つ間に、取得かほかの保存でタイムゾーンを受け取った。どちらが後に確定したかは応答の順では分からない
    /// （タイムゾーンの保存は版を進めない）ので、応答のゾーンを使わずに本人のプロフィールを読み直してもらう。
    @ObservationIgnored var onSuperseded: (() -> Void)?
    /// タイムゾーンの保存の応答（保存後の本人のプロフィール全体）。在席・ステータスの表示にも渡す（ほかの端末の保存を含むことがある）。
    @ObservationIgnored var onSaved: ((OwnProfile) -> Void)?

    @ObservationIgnored private let client: any TimeZoneClient
    @ObservationIgnored private let memory: DetectedTimeZoneMemory
    @ObservationIgnored private let device: () -> TimeZone
    @ObservationIgnored private let now: () -> Date
    /// 送信の失敗から次に送るまでの間隔。テストは短くする。
    @ObservationIgnored var retryDelay: Duration = .seconds(60)
    @ObservationIgnored private var foreground = false
    /// 前面にあるウィンドウ（シーン）。iPad で複数のウィンドウを開いているときは、どれかが前面にある間を前面とする。
    @ObservationIgnored private var activeScenes: Set<AnyHashable> = []
    @ObservationIgnored private var stopped = false
    /// 保存の応答を受け取るたびに進める。それより前に読み始めた取得の値で戻さない（保存しても版が進まないため）。
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var sendTask: Task<Void, Never>?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    /// 最後の送信の失敗の時刻と、そのときに送った値。同じ値は、そこから `retryDelay` の間は送らない（別の値になれば送る）。
    @ObservationIgnored private var failedAt: Date?
    @ObservationIgnored private var failedZone: String?
    /// 応答を失った（確定したか分からない）検出値。サーバーには送った値が残っているかもしれないので、端末の値が前回の検出値へ
    /// 戻っても、次の検出を送る。アカウントのゾーンが自動の間だけ持ち、手動になったら捨てる。
    @ObservationIgnored private var unsure: String?
    /// サーバーが拒否した（400）端末の値。端末の値が変わるまで送らない（アカウントに値がなくても）。
    @ObservationIgnored private var rejectedZone: String?
    /// タイムゾーンの保存の応答を最後に受け取った時刻。ほかの保存の応答の値が、それより古いかもしれない間の判定に使う。
    @ObservationIgnored private var zoneAnsweredAt: Date?
    /// ほかの保存（ステータス・在席・通知の一時停止）の応答の期限。これより前に送った応答は届かない。
    static let otherSaveTimeout: TimeInterval = 15
    /// 失敗の後の、時間をおいた送り直しを使ったか。
    @ObservationIgnored private var retried = false
    /// 使った本人のプロフィールの版の最大。これより古い応答からは、タイムゾーンも応答時刻も採らない
    /// （タイムゾーンだけの保存は版を進めないので、同じ版は使う）。
    @ObservationIgnored private var knownRev: Int64?
    /// タイムゾーンを受け取るたびに進める（取得・保存の応答・ほかの保存）。保存を送ったときから進んでいたら、その応答は使わない。
    @ObservationIgnored private var taken = 0
    /// 応答を待っている本人のプロフィールの保存（タイムゾーン・ステータス・在席・通知の一時停止）の数。
    @ObservationIgnored private var savesInFlight = 0
    /// 保存が重なった。応答の届く順はサーバーで確定した順と限らず、タイムゾーンだけの保存では版も進まないので、重なった保存の
    /// 応答のゾーンは使わず、全部の応答が届いたら本人のプロフィールを読み直す。
    @ObservationIgnored private var overlapped = false
    /// 保存の応答や取得のゾーンを使わずに、読み直しを待っている。表示しているゾーンがサーバーより古いかもしれないので、
    /// 端末の値と比べず、前回の検出値にも記録しない。読み直しが応答したとき、または重ならない保存の応答がゾーンを示したときに終わる。
    @ObservationIgnored private(set) var awaitingRead = false
    /// 待っている読み直しが失敗し、`retryDelay` を過ぎた。前面にいるときに読み直す。
    @ObservationIgnored private var rereadDue = false
    @ObservationIgnored private var rereadRetryTask: Task<Void, Never>?
    /// 保存の応答を待つ間に端末の値を確かめようとした。全部の保存が終わったら確かめる（新しい送信を終わる前の保存と重ねない）。
    @ObservationIgnored private var checkAfterSaves = false
    /// 失敗の後の時間をおいた送り直しの時が来たが、まだ送るかを判定していない（保存・読み直しを待つ間、バックグラウンドの間）。
    /// 判定できるようになったら、送り直しとして確かめる（失敗ごとに 1 回だけ）。
    @ObservationIgnored private var pendingResend = false
    /// 応答を待っている本人のプロフィールの取得の数。保存の応答のゾーンを使っても、その前に読み始めた取得が応答するまでは
    /// 落ち着いていない（取得が古ければ読み直す）ので、端末の値と比べない。
    @ObservationIgnored private var readsInFlight = 0
    /// 手動のゾーンを受け取った回数。送った後に手動になっていたら、今は自動に戻っていても、その送信の失敗を残さない。
    @ObservationIgnored private var manualTurns = 0
    /// 送った初回の自動反映のゾーン。応答か読み直しで反映を確かめたら、初回の案内を 1 回だけ示す（手動・400 なら捨てる）。
    /// 応答を採るかとは分ける（ほかの保存と重なった応答や、応答を失った後の読み直しでも確かめる）。
    @ObservationIgnored private var noticePending: String?
    /// 読み始めた取得（`beginRead` の戻り値）ごとの、読み始めたときの世代と送信の数。
    @ObservationIgnored private var readTokens: [Int: (generation: Int, sends: Int)] = [:]
    @ObservationIgnored private var lastReadToken = 0
    /// 始めた検出の送信の数。取得がどの送信より後に読み始めたかを比べる。
    @ObservationIgnored private var sendsStarted = 0
    /// 送っている検出値と、その送信を始めた後に読み始めた取得が、それを自動で示したか（送信が終わるまで保つ。後の取得が
    /// 別の端末のゾーンを示しても消さない）。
    @ObservationIgnored private var sendingZone: String?
    @ObservationIgnored private var shownWhileSending = false

    init(client: any TimeZoneClient, server: String, userID: String, defaults: UserDefaults?,
         device: @escaping () -> TimeZone = { TimeZone.autoupdatingCurrent }, now: @escaping () -> Date = { Date() }) {
        self.client = client
        memory = DetectedTimeZoneMemory(server: server, userID: userID, defaults: defaults)
        self.device = device
        self.now = now
        detected = device().identifier
    }

    private var sending: Bool { sendTask != nil }

    // MARK: - 本人のプロフィール

    /// 本人のプロフィールを読み始める。結果は `receiveRead(_:from:)` に渡す。
    func beginRead() -> Int {
        if !stopped {
            readsInFlight += 1
            if readFailedBeforeKnown { readFailedBeforeKnown = false }
        }
        lastReadToken += 1
        readTokens[lastReadToken] = (generation, sendsStarted)
        // 応答のなかった取得（失敗・取り消し）の分は、古いものから捨てる。
        if readTokens.count > 32, let oldest = readTokens.keys.min() { readTokens[oldest] = nil }
        return lastReadToken
    }

    /// 読んだ本人のプロフィールの設定。読み始めた後に保存の応答（ほかの保存を含む）のタイムゾーンを使っていたら、どちらが後に
    /// 確定したかは分からない（タイムゾーンの保存は版を進めない）ので、取得のゾーンは使わずに 1 回読み直してもらう。
    func receiveRead(_ profile: OwnProfile, from token: Int) {
        guard !stopped else { return }
        if readsInFlight > 0 { readsInFlight -= 1 }
        let started = readTokens.removeValue(forKey: token)
        let read = started?.generation ?? -1
        // 送っている検出値の反映を、送信を始めた後に読み始めた取得が自動で示した（その送信の応答を失っても反映済みとする）。
        if let sendingZone, let zone = profile.timeZone, zone.automatic, zone.name == sendingZone,
           started?.sends == sendsStarted {
            shownWhileSending = true
        }
        // タイムゾーンを返さない旧サーバーでは、待つものがない。
        guard profile.timeZone != nil else {
            if setting == nil, !unsupported { unsupported = true }
            endWait()
            return
        }
        guard read == generation else {
            requestReread()
            return
        }
        // 保存の応答を待つ間に届いた取得は、その保存と重なる（どちらが後に確定したかは分からない）。値は示すが、
        // 待っている保存の応答のゾーンは使わず、全部の応答の後に読み直すまで端末の値と比べない。
        if savesInFlight > 0 {
            overlapped = true
            awaitingRead = true
        } else if awaitingRead {
            // 読み直しを待っていたなら、ここで終わる（古い版で使わなくても、表示している値はこの取得以後のもの）。
            endWait()
            guard takesRev(profile) else {
                check()
                return
            }
            taken += 1
            apply(profile.timeZone)
            return
        }
        guard takesRev(profile) else { return }
        taken += 1
        apply(profile.timeZone)
    }

    /// 本人のプロフィールの取得に失敗した。読み直しを待っているなら、`retryDelay` の後に（バックグラウンドなら前面に戻ったときに）
    /// 読み直す。
    func readFailed() {
        guard !stopped else { return }
        if readsInFlight > 0 { readsInFlight -= 1 }
        if setting == nil, !unsupported { readFailedBeforeKnown = true }
        guard awaitingRead else { return }
        rereadRetryTask?.cancel()
        let delay = retryDelay
        rereadRetryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            // 眠りが終わった後に取り消された（新しい予定に置き換えた・待ちを終えた）なら何もしない。
            guard let self, !Task.isCancelled, !stopped, awaitingRead else { return }
            rereadRetryTask = nil
            if foreground { requestReread() } else { rereadDue = true }
        }
    }

    /// 本人のプロフィールの保存（ステータス・在席・通知の一時停止）を送る・応答を受け取った（失敗を含む）。応答は終わる前に渡す。
    func saveStarted() {
        guard !stopped else { return }
        if savesInFlight > 0 { overlapped = true }
        savesInFlight += 1
    }

    func saveEnded() {
        guard !stopped, savesInFlight > 0 else { return }
        savesInFlight -= 1
        guard savesInFlight == 0 else { return }
        let pendingCheck = checkAfterSaves
        checkAfterSaves = false
        if overlapped {
            overlapped = false
            // タイムゾーンを返さない旧サーバーでは読み直さない。
            guard setting != nil || awaitingRead else { return }
            // 応答のないまま終わった保存もサーバーで確定したかもしれないので、それより前に読み始めた取得では待ちを終えない。
            generation += 1
            requestReread()
            return
        }
        if pendingCheck { check() }
    }

    /// 本人のプロフィールを読み直してもらい、応答まで端末の値と比べない。
    private func requestReread() {
        awaitingRead = true
        rereadDue = false
        rereadRetryTask?.cancel(); rereadRetryTask = nil
        onSuperseded?()
    }

    private func endWait() {
        awaitingRead = false
        rereadDue = false
        rereadRetryTask?.cancel(); rereadRetryTask = nil
    }

    /// 重なった保存の応答。ゾーンは使わず、全部の応答の後の読み直しに任せる。それより前に読み始めた取得の値でも戻さない。
    private func receiveOverlapped() {
        generation += 1
        awaitingRead = true
    }

    /// タイムゾーンの保存の応答。`sent` は送ったときの `taken`。使ったかを返す。
    private func receiveSaved(_ profile: OwnProfile, sent: Int) -> Bool {
        guard !stopped, let zone = profile.timeZone else { return false }
        // 応答の時刻は記録する。その前にサーバーが書いた、ほかの保存の遅れた応答で、読み直した値を戻さない。
        if overlapped {
            if !isOlderRev(profile) { zoneAnsweredAt = now() }
            receiveOverlapped()
            return false
        }
        // 待つ間に取得・ほかの保存でタイムゾーンを受け取っていたら、応答のゾーンは使わずに読み直す。
        guard taken == sent else {
            if !isOlderRev(profile) { zoneAnsweredAt = now() }
            // それより前に読み始めた取得の値でも戻さない。
            generation += 1
            requestReread()
            return false
        }
        guard takesRev(profile) else { return false }
        taken += 1
        generation += 1
        zoneAnsweredAt = now()
        settleAfterSave()
        apply(zone)
        return true
    }

    /// 知っている版より古いか（版のない応答は古くない）。
    private func isOlderRev(_ profile: OwnProfile) -> Bool {
        guard let rev = profile.rev, let knownRev else { return false }
        return rev < knownRev
    }

    /// 知っている版より古くなければ、その版を覚えて真を返す。版のない応答（旧サーバー）は使う。
    private func takesRev(_ profile: OwnProfile) -> Bool {
        guard let rev = profile.rev else { return true }
        if let knownRev, rev < knownRev { return false }
        knownRev = rev
        return true
    }

    /// ほかの保存（ステータス・在席・通知の一時停止）の応答と 409 で返った本人のプロフィール。保存しても版が進まないので、
    /// タイムゾーンの保存の応答を待っている間と、その応答から保存の期限（15 秒）の間は、それより前にサーバーが書いた値
    /// かもしれないため使わない。使ったら、それより前に読み始めた取得の値で戻さない。
    func receiveOtherSave(_ profile: OwnProfile) {
        guard !stopped, let zone = profile.timeZone else { return }
        if overlapped {
            receiveOverlapped()
            return
        }
        guard !sending, !saving else { return }
        if let zoneAnsweredAt {
            let elapsed = now().timeIntervalSince(zoneAnsweredAt)
            if elapsed >= 0, elapsed < Self.otherSaveTimeout { return }
        }
        guard takesRev(profile) else { return }
        taken += 1
        generation += 1
        settleAfterSave()
        apply(zone)
    }

    /// 保存の応答のゾーンを使った。それより前に読み始めた取得が応答を待っていれば、その応答まで（古ければ読み直すまで）
    /// 端末の値と比べない。待っていなければ、読み直しの待ちも終わる。
    private func settleAfterSave() {
        if readsInFlight > 0 {
            awaitingRead = true
        } else {
            endWait()
        }
    }

    private func apply(_ zone: OwnTimeZone?) {
        guard let zone else { return }
        if setting != zone { setting = zone }
        if unsupported { unsupported = false }
        if readFailedBeforeKnown { readFailedBeforeKnown = false }
        // 手動の間は送らないので、失敗の後の待ちも捨てる。初回の案内も示さない。
        if !zone.automatic {
            manualTurns += 1
            noticePending = nil
            dropPendingDetection()
        } else if let pending = noticePending, let name = zone.name, name != pending, !awaitingRead {
            // 別の値で確定した（ほかの端末の値など）。後で同じ値に戻っても、初回の案内は示さない。
            noticePending = nil
        } else if let pending = noticePending, zone.name == pending {
            // 初回の反映を、応答か読み直しで確かめた。応答を失った送信の再送は要らない。
            noticePending = nil
            notice = UserTimeZoneText.applied(pending)
            if unsure == pending {
                clearFailure()
                memory.value = pending
            }
        }
        // 応答を失った検出値を、保存の後に受け取ったゾーン（取得・保存の応答・ほかの保存）が自動で示したら、反映済みとする。
        // 前回の検出値にして送り直さない（後で別の端末が保存したゾーンを上書きしない）。読み直しを待つ間の値は数えない。
        if zone.automatic, !awaitingRead, let name = zone.name, unsure == name {
            clearFailure()
            memory.value = name
        }
        // 自動になった（自動のまま受け取った）なら、この端末の値と合っているかを確かめる。
        check()
    }

    // MARK: - 端末の検出

    /// シーンが前面に来た・離れた。前面に来たら端末のタイムゾーンを読み直す。
    /// `scene` はウィンドウ（シーン）ごとの識別子。背面に移ったほかのウィンドウの通知で、前面のウィンドウの確認を止めない。
    func sceneChanged(active: Bool, scene: AnyHashable = TimeZoneStore.mainScene) {
        guard !stopped else { return }
        if active { activeScenes.insert(scene) } else { activeScenes.remove(scene) }
        foreground = !activeScenes.isEmpty
        if active { check() }
    }

    /// ウィンドウ（シーン）の画面が閉じた。そのウィンドウを前面の数から外す（背面へ移らずに閉じた場合）。
    func sceneEnded(_ scene: AnyHashable) {
        guard activeScenes.contains(scene) else { return }
        sceneChanged(active: false, scene: scene)
    }

    /// ウィンドウが 1 つのとき（テストなど）の識別子。
    static let mainScene: AnyHashable = "main"

    /// 端末のタイムゾーンが変わった（`NSSystemTimeZoneDidChange`）。
    func deviceZoneChanged() {
        guard !stopped else { return }
        let zone = device().identifier
        if detected != zone { detected = zone }
        check()
    }

    /// 自動の間、端末の値を送るか決める。`resend` は失敗の後の送り直し（待つ間隔を過ぎている）。
    private func check(resend: Bool = false) {
        let zone = device().identifier
        if detected != zone { detected = zone }
        guard !stopped else { return }
        if resend { pendingResend = true }
        guard foreground else { return }
        // 読み直しを待つ間は、表示しているゾーンと比べない（送っていない検出を確定済みとして残しうる）。
        if awaitingRead {
            if rereadDue { requestReread() }
            return
        }
        // 保存の応答を待つ間は送らず、全部の保存が終わったら確かめる。
        guard savesInFlight == 0 else {
            checkAfterSaves = true
            return
        }
        guard let setting, setting.automatic, !sending, !saving else { return }
        let resending = pendingResend
        pendingResend = false
        if let rejectedZone {
            guard rejectedZone != zone else { return }
            self.rejectedZone = nil
        }
        let action: TimeZoneDetection = unsure != nil ? .send : TimeZoneDetection.action(detected: zone, last: memory.value, zone: setting)
        switch action {
        case .skip: return
        case .keep: memory.value = zone
        case .send:
            // 時計が戻った（経過が負）ときは待たない。
            if !resending, failedZone == zone, let failedAt {
                let elapsed = now().timeIntervalSince(failedAt)
                if elapsed >= 0, elapsed < retryDelay.seconds { return }
            }
            // 送り直しは、失敗した値をもう一度送るときだけ（待つ間に端末の値が変わったら、新しい送信として数え直す）。
            send(zone, first: setting.name == nil, resend: resending && failedZone == zone)
        }
    }

    private func send(_ zone: String, first: Bool, resend: Bool) {
        retryTask?.cancel(); retryTask = nil
        // 時間をおいた送り直しは、失敗ごとに 1 回だけ。送り直し以外の送信（前面への復帰・端末の変更）から数え直す。
        if !resend { retried = false }
        let client = self.client
        let sent = taken
        let turns = manualTurns
        sendsStarted += 1
        sendingZone = zone
        shownWhileSending = false
        // 初回の反映の案内は、反映を確かめたときに 1 回だけ示す（応答を失っても、ほかの保存と重なっても待つ）。
        if first { noticePending = zone }
        saveStarted()
        sendTask = Task { [weak self] in
            let result: Result<OwnProfile, any Error>
            do { result = .success(try await client.updateTimeZone(zone, automatic: nil)) } catch { result = .failure(error) }
            // サインアウト・アカウント切替の後は、結果を使わず、失敗も示さない。
            guard let self, !stopped else { return }
            // 応答を渡した後に終える（重なっていれば、全部の応答の後に読み直す）。
            defer { saveEnded() }
            sendTask = nil
            let shown = shownWhileSending
            sendingZone = nil
            shownWhileSending = false
            switch result {
            case .success(let profile):
                clearFailure()
                memory.value = zone
                onSaved?(profile)
                // 手動の応答（ほかの端末が手動にしていて、検出は書かれなかった）なら、採らなくても初回の案内は示さない。
                if profile.timeZone?.automatic == false { noticePending = nil }
                // 採った応答は `apply` で初回の案内を示す。採らなかった応答は、読み直しで確かめたときに示す。
                if !receiveSaved(profile, sent: sent) {
                    // 古い版か、待つ間に別の値を受け取って使わなかったときも、送る間に変わった端末の値を確かめる。
                    check()
                }
            case .failure(let error):
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                // サーバーが知らない名前は、端末の設定が変わるまで送らない。
                if case ZooError.rejected(400, _) = error {
                    memory.value = zone
                    rejectedZone = zone
                    unsure = nil
                    noticePending = nil
                } else if setting?.automatic == true, manualTurns == turns, shown {
                    // 送っている間に読み始めた取得が、この値の反映を自動で示していた。応答は失っても反映済みとし、送り直さない
                    // （後の取得が別の端末のゾーンを示していても、この端末の古い検出で上書きしない）。
                    clearFailure()
                    memory.value = zone
                    if noticePending == zone {
                        noticePending = nil
                        notice = UserTimeZoneText.applied(zone)
                    }
                } else if setting?.automatic == true, manualTurns == turns {
                    failedAt = now()
                    failedZone = zone
                    unsure = zone
                    // 送る前に読み始めた取得の値では、反映を確かめない（保存より前の値かもしれない）。読み直してもらう。
                    generation += 1
                    scheduleRetry()
                } else {
                    // 送った後に手動になっていたら（今は自動に戻っていても）、失敗も送り直しも残さない（手動になるたびに消すのと同じ）。
                    // 端末の今のゾーンを前回の検出値とし、端末のゾーンが次に変わるまで送らない（後で別の端末が自動へ戻して
                    // 保存したゾーンを、この端末の古い検出で上書きしない）。
                    noticePending = nil
                    memory.value = device().identifier
                }
                // 送っている間に端末の値が変わっていたら、その値を確かめる（失敗した値は、待つ間隔と 400 の抑止のとおり送らない）。
                check()
            }
        }
    }

    /// 手動になった。失敗の後の待ち（送り直し・応答のない保存の後の再送）があれば捨て、端末の今のゾーンを前回の検出値とする
    /// （端末のゾーンが次に変わるまで送らない。後で別の端末が自動へ戻して保存したゾーンを、この端末の古い検出で上書きしない）。
    private func dropPendingDetection() {
        if failedZone != nil || unsure != nil || retryTask != nil || pendingResend {
            memory.value = device().identifier
        }
        clearFailure()
    }

    private func clearFailure() {
        retryTask?.cancel(); retryTask = nil
        failedAt = nil
        failedZone = nil
        unsure = nil
        retried = false
        pendingResend = false
    }

    /// 失敗の後、`retryDelay` の後に 1 回だけ送り直す。バックグラウンドの間は送らず、前面に戻ったときの確認に任せる。
    private func scheduleRetry() {
        guard !retried else { return }
        retried = true
        let delay = retryDelay
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            // 眠りが終わった後に取り消された（新しい送信・手動への切り替え）なら何もしない。
            guard let self, !Task.isCancelled, !stopped else { return }
            retryTask = nil
            check(resend: true)
        }
    }

    // MARK: - 設定画面

    /// 「自動で設定する」の切り替え。自動に戻すときは端末の今の値を保存する。手動にするときは、自動の間に示していた値
    /// （端末の値）を手動で保存する。保存済みの値はほかの端末が検出した値かもしれないので、示していない値には切り替えない。
    func setAutomatic(_ on: Bool) {
        guard let setting, setting.automatic != on else { return }
        let device = self.device().identifier
        if on {
            save(device, automatic: true, detected: device)
            return
        }
        // サーバーが端末の値を拒否したら（400）、保存済みの値（未設定なら UTC）を手動で残す（選択の画面を開けるように）。
        let kept = setting.name ?? "UTC"
        // 拒否を知っているなら、端末の値は送らない。未設定のまま前回の検出値と同じなのは拒否されたときだけなので、
        // 起動し直した後もそれで判断する。
        let rejected = device == rejectedZone || (setting.name == nil && device == memory.value)
        if rejected {
            save(kept, automatic: false, detected: nil)
        } else {
            save(device, automatic: false, detected: nil, fallback: kept == device ? nil : kept)
        }
    }

    /// 手動の間に選んだタイムゾーン。
    func choose(_ name: String) {
        guard let setting, !setting.automatic, setting.name != name else { return }
        save(name, automatic: false, detected: nil)
    }

    /// `fallback`: 手動の保存をサーバーが拒否したら（400）、拒否を示したうえで代わりに手動で保存する値。
    private func save(_ name: String, automatic: Bool, detected: String?, fallback: String? = nil, keepError: Bool = false) {
        guard !stopped, !saving else { return }
        saving = true
        if !keepError { error = nil }
        let client = self.client
        let pending = sendTask
        saveTask = Task { [weak self] in
            // 自動の送信と重ねず、その応答の後に保存する（遅れた応答で設定画面の変更を戻さない）。
            await pending?.value
            // 待つ間にサインアウト・アカウント切替があれば送らない。
            guard let self, !stopped, !Task.isCancelled else { return }
            let sent = taken
            // 自動へ戻す値は、送る前に端末の前回の検出値として記録する。応答を失っても、後の取得が自動を示したときに
            // 同じ値を二重に送らない（失敗して手動のままなら送らない。400 の値は、端末が変わるまで送らない）。
            if let detected { memory.value = detected }
            saveStarted()
            let result: Result<OwnProfile, any Error>
            do { result = .success(try await client.updateTimeZone(name, automatic: automatic)) } catch { result = .failure(error) }
            guard !stopped else { return }
            defer { saveEnded() }
            saveTask = nil
            saving = false
            switch result {
            case .success(let profile):
                if automatic {
                    clearFailure()
                } else {
                    // 手動にした。待っていた検出は捨て、端末の今の値を前回の検出値とする。初回の案内も示さない。
                    dropPendingDetection()
                    noticePending = nil
                }
                onSaved?(profile)
                // 古い版か、待つ間に別の値を受け取って使わなかったときも、保存の間に変わった端末の値を確かめる。
                if !receiveSaved(profile, sent: sent) { check() }
            case .failure(let error):
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                if case ZooError.rejected(400, _) = error {
                    self.error = UserTimeZoneText.invalid
                    if let fallback {
                        save(fallback, automatic: false, detected: nil, keepError: true)
                        return
                    }
                } else {
                    self.error = UserTimeZoneText.saveFailed
                    // 応答を失った保存も、サーバーで確定したかもしれない（手動から自動への切り替えなら、表示が手動のまま
                    // 送らなくなる）。保存より前に読み始めた取得は使わず、保存の後に読み直す（重なっていれば全部の応答の後）。
                    generation += 1
                    if overlapped { awaitingRead = true } else { requestReread() }
                }
                // 自動のままなら、保存の間に変わった端末の値を確かめる（読み直しを待つ間は、その後に確かめる）。
                check()
            }
        }
    }

    /// サインアウト・アカウント切替。以後の応答は捨て、失敗も示さない。
    func shutdown() {
        stopped = true
        sendTask?.cancel(); sendTask = nil
        saveTask?.cancel(); saveTask = nil
        retryTask?.cancel(); retryTask = nil
        rereadRetryTask?.cancel(); rereadRetryTask = nil
        savesInFlight = 0
        overlapped = false
        checkAfterSaves = false
        pendingResend = false
        readsInFlight = 0
        awaitingRead = false
        rereadDue = false
        noticePending = nil
        readTokens = [:]
        sendingZone = nil
        shownWhileSending = false
        readFailedBeforeKnown = false
        unsupported = false
        setting = nil
        saving = false
        error = nil
        notice = nil
    }
}

private extension Duration {
    var seconds: TimeInterval {
        let parts = components
        return TimeInterval(parts.seconds) + TimeInterval(parts.attoseconds) / 1e18
    }
}

#if DEBUG
extension PreviewChatClient {
    func updateTimeZone(_ name: String, automatic: Bool?) async throws -> OwnProfile {
        if failingKinds.contains("updateTimeZone") {
            await respond("updateTimeZone", ())
            throw ZooError.rejected(503, "")
        }
        // サーバーと同じく、端末が解釈できない名前と固定の時差は拒否する。
        guard TimeZone(identifier: name) != nil, !name.hasPrefix("GMT+"), !name.hasPrefix("GMT-") else {
            throw ZooError.rejected(400, "unknown time zone")
        }
        if let automatic {
            previewTimeZone = OwnTimeZone(name: name, automatic: automatic)
        } else if previewTimeZone.automatic {
            previewTimeZone.name = name
        }
        return await respond("updateTimeZone", previewOwnProfile)
    }
}
#endif
