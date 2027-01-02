import Foundation
import Observation

/// 在席と通知の一時停止の共有処理。アカウント（`WorkspaceStore`）ごとに 1 つだけ持ち、サインアウト・アカウント切替で止める。
///
/// - 自分の在席: シーンが残り OS が実行を許す間（背面を含む）、最終操作から 60 分未満なら 30 秒ごとに
///   `POST /api/presence/heartbeat` を送り、無操作 60 分までの残り秒数を添える。OS が止めている間は送らず、
///   最後の成功から 90 秒を過ぎたら、次の操作まで再開しない（アプリを前面へ戻すのも操作に数える）。
/// - 相手の在席: ランプを表示している相手を 1 つの照会にまとめ、前面にいる間だけ 30 秒ごとに読む。
/// - 本人の設定: 手動の離席・自動への復帰と、通知の一時停止・再開を `PATCH /api/users/me/profile` で保存する。
///   本人のプロフィールの取得は `WorkspaceStore.loadOwnProfile()` が 1 回だけ行い、結果をここへ渡す。
@Observable @MainActor
final class PresenceStore {
    /// 本人の在席・手動の離席・通知の一時停止。
    private(set) var own = OwnPresence()
    /// 表示中の相手の在席。照会していない・結果にない・失敗した相手は含まない（不明）。
    private(set) var others: [String: Presence] = [:]
    /// 本人の設定を保存中か。本人メニューは 1 件ずつ保存する。
    private(set) var saving = false
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    /// 表示している在席・通知の一時停止の設定を読んだ本人のプロフィールの版（取得・保存の応答・409・ステータスの保存の応答）。
    /// 保存の `base_rev` に送る。名簿（Shape）で進んだ版は使わない（古い表示からの保存を 409 にするため）。
    /// 画面が観測する（ステータスの保存の応答などで版だけが進んでも、離席のボタンを描き直して新しい版を持たせる）。
    private(set) var settingsRev: Int64?
    /// 保存の応答と、409 で返ったサーバーの今の本人のプロフィールを、本人の行の記録へ渡す
    /// （受け入れた本人の行より版が新しいときだけ、ステータスもその値にそろえる。`WorkspaceStore.receiveOwnProfileAnswer`）。
    @ObservationIgnored var onProfileSaved: ((OwnProfile) -> Void)?
    @ObservationIgnored var onProfileConflict: ((OwnProfile) -> Void)?
    /// 本人の設定の保存を送る（`true`）・終えた（`false`。応答は先に `onProfileSaved`・`onProfileConflict` へ渡す）。
    @ObservationIgnored var onSaving: ((Bool) -> Void)?

    let userID: String
    @ObservationIgnored private let client: any PresenceClient
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var heartbeat = HeartbeatSchedule()
    @ObservationIgnored private var query = PresenceQuerySchedule()
    @ObservationIgnored private var targets: [String: Target] = [:]
    @ObservationIgnored private var targetOrder = 0
    /// 照会で相手が省かれた回数（省かれた順番に使う）。
    @ObservationIgnored private var leftOutCount = 0
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var foreground = false
    /// 前面にあるウィンドウ（シーン）。どれかがあれば前面として扱う。
    @ObservationIgnored private var activeScenes: Set<AnyHashable> = []
    /// 回線があるか（`connectionChanged(online:)`）。回線がない間は送信も照会もしない。
    @ObservationIgnored private var online = true
    /// 起動後か、最後に前面にいた後でバックグラウンドへ移ったか。次に前面へ来たときだけ、開いた操作として数える。
    @ObservationIgnored private var reopening = true
    /// 端末のロックを解いた時刻（保護されたデータが使えるようになった）。解いた直後に前面へ戻ったのは、ロックの前に前面にあった
    /// zoo へ戻っただけなので、開いた操作に数えない（ほかのアプリから zoo へ切り替えたときは数える）。
    @ObservationIgnored private var unlockedAt: Date?
    /// ロックを解いた後、この時間内に前面へ戻ったら、ロックの前に前面にあった zoo へ戻ったとみなす。
    static let unlockReturnWindow: TimeInterval = 3
    @ObservationIgnored private var heartbeatTimer: Task<Void, Never>?
    @ObservationIgnored private var queryTimer: Task<Void, Never>?
    @ObservationIgnored private var dndTimer: Task<Void, Never>?
    /// 送信中の heartbeat と照会。シーンの切断・サインアウトで取り消し、非表示では照会を取り消す。
    @ObservationIgnored private var heartbeatTask: Task<Void, Never>?
    @ObservationIgnored private var queryTask: Task<Void, Never>?
    /// 送信の判定を作り直すたびに進める（シーンの切断・サインアウト）。それより前に送った heartbeat の応答は使わない。
    @ObservationIgnored private var heartbeatEpoch = 0
    /// 「アクティブに変更」の直後の送信の結果を待つ呼び出し。
    @ObservationIgnored private var forcedWaiters: [CheckedContinuation<Bool, Never>] = []
    /// 最新の heartbeat の番号。古い応答の在席は表示しない。
    @ObservationIgnored private var beatSequence = 0
    /// 本人の設定を保存するたびに進める。保存より前に送った heartbeat の応答では表示を変えない。保存より前に読み始めた取得は、
    /// 表示している設定より新しい版を返したときだけ使う（`receive(_:from:)`。版を返さない旧 API や同じ版・古い版は使わない）。
    @ObservationIgnored private var ownGeneration = 0
    /// 送信中の heartbeat が送る直前に数え直した残り秒数（送信の番号と組）。延長が切れたかの判定に使う。
    /// 送る時刻も記録し、送った後に失敗しても、次の定期の送信はその時刻から数える。
    @ObservationIgnored private var sentRemaining: (sequence: Int, seconds: Int, at: Date)?
    /// 本人のランプを消した回数（回線の切断・送信の停止・シーンの切断・heartbeat の失敗）。それより前に読み始めた取得の自動判定の在席で、ランプを戻さない。
    @ObservationIgnored private var lampClears = 0
    /// 受理して表示に使った heartbeat の数。本人のプロフィールを読み始めた後に表示に使っていれば、その在席を優先する。
    @ObservationIgnored private var beatsAccepted = 0

    private struct Target {
        /// 表示中の登録ごとの共有チャンネル（ゲストの照会に使う。`nil` はチャンネルなしの登録）。
        var registrations: [String?]
        /// 最後に表示した順番。上限を超えたときは、最近表示した相手を優先する。
        var order: Int
        /// 登録の世代。表示がすべて外れて登録し直したら変わる（外れる前に始めた照会の応答を、登録し直した表示に使わない）。
        var generation: Int

        /// 照会で相手が省かれたチャンネル（相手が退出したチャンネルの過去の投稿など、もう共有していない）と、省かれた順番。
        /// 次の照会は、表示中のほかの共有チャンネルで行う。そのチャンネルで答えが返るか、その登録がすべて外れたら消す。
        var unshared: [String: Int] = [:]

        /// 照会に使うチャンネル（最後に登録したもののうち、相手が省かれていないもの）。すべて省かれていたら、
        /// 省かれたのが最も前のもの（定期の照会で順に試し、相手が参加し直したチャンネルを見つける）。
        var channelID: String? {
            let channels = registrations.compactMap { $0 }
            if let shared = channels.last(where: { unshared[$0] == nil }) { return shared }
            return channels.min { unshared[$0, default: 0] < unshared[$1, default: 0] }
        }
    }

    /// 本人のプロフィールを読み始めた時点の状態（`beginProfileRead()`）。
    struct ProfileRead: Sendable {
        fileprivate let generation: Int
        fileprivate let beats: Int
        fileprivate let lampClears: Int
    }

    /// 本人メニューの保存の結果。
    enum SaveResult: Equatable, Sendable {
        case saved
        /// 自動判定には戻したが、この端末から在席を更新できなかった。
        case savedWithoutReport
        /// 別の端末などの変更が先に保存されていた（409）。サーバーの今の値を表示し、保存していない。
        case conflict
        /// 期限（15 秒）までに応答がなかった。サーバーでは保存が確定しているかもしれない。
        case timedOut
        case failed

        /// 手動離席・通知の一時停止の保存の 409 の文言（Web・TUI・Android の本人メニューと同じ設定の文言）。
        /// 更新の原因（ほかの端末か、結果の分からない先の保存か）は決めつけない。
        static let conflictMessage = "保存されている設定が、表示していたものより新しくなっていました。今の設定を表示しています。もう一度選んでください。"

        /// 409 と期限切れの文言。結果の分からない保存があり得るので、409 では更新の原因（別の変更か、先の保存か）を
        /// 決めつけず、期限切れでは結果を確かめられなかったことを示す（ステータスの保存の期限切れと同じ文言）。
        /// ほかの結果は画面が決める。
        var message: String? {
            switch self {
            case .conflict: Self.conflictMessage
            case .timedOut: UserStatusSaveMessage.timedOut
            case .saved, .savedWithoutReport, .failed: nil
            }
        }
    }

    /// 直近の本人の操作が、止まっていた送信を再開したならその時刻（その後の操作が再開しなければ `nil`）。
    /// 「アクティブに変更」のボタンに触れた時点の操作が再開した送信を、保存の後の送信として使う。
    @ObservationIgnored private var resumedAt: Date?
    /// 本人のプロフィール（取得・保存の応答・409）を表示に反映した回数。待つ間に新しい設定を取り込んだかの判定に使う。
    @ObservationIgnored private var profilesApplied = 0
    /// 直前の保存の成功の応答を表示に採用したか（待つ間に新しい版を取り込んでいたら採用しない）。
    @ObservationIgnored private var lastSaveAdopted = false

    init(client: any PresenceClient, userID: String, now: @escaping () -> Date = { Date() }) {
        self.client = client
        self.userID = userID
        self.now = now
    }

    /// ランプに出す在席。自分は本人の値、相手は照会の結果。
    func presence(of userID: String) -> Presence? {
        userID == self.userID ? own.shown : others[userID]
    }

    // MARK: - シーンと操作

    /// シーンの状態が変わった（`scenePhase`）。前面に来たら相手の照会を再開し、起動後とバックグラウンドからの復帰のときだけ
    /// 開いた操作として数える（通知センターや着信などのシステムの割り込みで `.inactive` から戻っただけでは数えない）。
    /// 前面を離れたら相手の照会だけを止める。自分の送信は、OS が実行を許す間だけ続く。
    /// `scene` はウィンドウ（シーン）ごとの識別子。iPad で複数のウィンドウを開いているときは、どれかが前面にある間は前面として扱う
    /// （背面に移ったほかのウィンドウの通知で、前面のウィンドウの照会を止めない）。
    func sceneChanged(active: Bool, background: Bool = false, scene: AnyHashable = PresenceStore.mainScene) {
        guard !stopped else { return }
        if active { activeScenes.insert(scene) } else { activeScenes.remove(scene) }
        let active = !activeScenes.isEmpty
        // ほかのウィンドウが前面に残っていれば、アプリを開き直したことにはしない。
        if background, !active { reopening = true }
        let wasForeground = foreground
        foreground = active
        guard active else {
            // 非表示の間は照会しない。進行中の照会も取り消し、その応答は復帰後の表示に使わない。
            stopQuery()
            return
        }
        // 送信と自分の点は、起動後（とシーンの切断の後）に初めて前面へ来たときから始める。
        started = true
        // ほかのウィンドウが前面にあるまま、別のウィンドウが前面に来ただけなら、照会を始め直さない。
        guard !wasForeground else { return }
        refreshNotificationPause()
        if reopening {
            reopening = false
            let unlocked = unlockedAt.map { now().timeIntervalSince($0) } ?? .infinity
            unlockedAt = nil
            if (0...Self.unlockReturnWindow).contains(unlocked) {
                // ロックを解いて前面へ戻っただけ（フォーカスの変化）。操作には数えず、送信は期限と操作の条件で判定する
                // （無操作 60 分や 90 秒の期限を過ぎていれば、次の操作まで送らない）。
                pumpHeartbeat()
            } else {
                recordActivity()
            }
        }
        query.wake()
        pumpQuery()
    }

    /// 端末のロックを解いた（`UIApplication.protectedDataDidBecomeAvailableNotification`）。直後に前面へ戻っても操作に数えない。
    /// パスコードのない端末ではこの通知がないので、ロックを解いて戻るのも開いた操作に数える。
    func deviceUnlocked() {
        guard !stopped else { return }
        unlockedAt = now()
    }

    /// 最後に記録した本人の操作の時刻（テストと診断用）。
    var lastActivity: Date? { heartbeat.lastInput }

    /// 本人が明示的に zoo を開いた（通知を押したなど）。ロックを解いた直後に前面へ来た場合も、開いた操作に数える。
    func explicitlyOpened() {
        guard !stopped else { return }
        // まだ前面へ来ていなければ、その前面化を開いた操作として数える。
        unlockedAt = nil
        recordActivity()
    }

    /// ウィンドウ（シーン）の画面が閉じた。そのウィンドウを前面の数から外す（切断の前に背面へ移らなかった場合）。
    func sceneEnded(_ scene: AnyHashable) {
        guard activeScenes.contains(scene) else { return }
        sceneChanged(active: false, scene: scene)
    }

    /// ウィンドウが 1 つのとき（テストなど）の識別子。
    static let mainScene: AnyHashable = "main"

    /// 回線の有無が変わった。回線がなくなったら照会を取り消して応答を捨て（失敗には数えない）、送信を止める。
    /// 回線が戻ったら、前面なら直ちに照会し、送信は期限と操作の条件に従って再開する。
    func connectionChanged(online: Bool) {
        guard !stopped, online != self.online else { return }
        self.online = online
        if online {
            pumpHeartbeat()
            // 回線のない間に失敗で延ばした待ちは打ち切る（前回から 5 秒の間隔は守る）。
            query.reconnected()
            pumpQuery()
        } else {
            stopQuery()
            // 送信中の heartbeat を取り消して応答を捨て、「アクティブに変更」の即時送信の予約も取り消す。
            // 最後の操作と確認済みの送信の時刻は保ち、回線が戻ったら、それらで期限を判定する。
            heartbeatTimer?.cancel(); heartbeatTimer = nil
            heartbeatTask?.cancel(); heartbeatTask = nil
            heartbeatEpoch += 1
            beatSequence += 1
            heartbeat.abort()
            resumeForcedWaiters(false)
            // 送れない間は、ほかの端末が動いているかもしれないので、自分の点は不明にする。
            forgetOwnPresence()
            // 相手の在席も確かめられないので不明にする（回線が戻ったら直ちに読み直す）。
            if !others.isEmpty { others = [:] }
        }
    }

    /// 最後のシーンが切断された。次に開かれるまで送らない。
    func sceneDisconnected() {
        guard !stopped else { return }
        // 次にシーンが前面に来るまで、保存の応答や操作でも送信を再開しない。
        started = false
        foreground = false
        activeScenes = []
        reopening = true
        stopHeartbeat()
        stopQuery()
        forgetOwnPresence()
    }

    /// 本人の操作（タップ・スクロール・キー入力）。止めていた送信は、この操作で直ちに再開する。
    func recordActivity() {
        guard started, !stopped else { return }
        let at = now()
        let restarted = heartbeat.input(at: at)
        resumedAt = restarted ? at : nil
        if restarted || heartbeatTimer == nil { pumpHeartbeat() }
    }

    /// 操作の時刻だけを記録し、送信は始めない（「アクティブに変更」の保存の前）。
    private func noteActivity() {
        guard started, !stopped else { return }
        _ = heartbeat.input(at: now())
    }

    /// サインアウト・アカウント切替。以後の応答は捨てる。
    func shutdown() {
        stopped = true
        stopHeartbeat()
        stopQuery()
        dndTimer?.cancel(); dndTimer = nil
        targets = [:]
        others = [:]
        own = OwnPresence()
    }

    /// 送信を取り消し、判定を作り直す。進行中の応答は捨て、「アクティブに変更」の待ちには失敗を返す。
    private func stopHeartbeat() {
        heartbeatTimer?.cancel(); heartbeatTimer = nil
        heartbeatTask?.cancel(); heartbeatTask = nil
        heartbeatEpoch += 1
        beatSequence += 1
        heartbeat = HeartbeatSchedule()
        resumeForcedWaiters(false)
    }

    /// 照会を取り消す。進行中の照会の応答は捨て、失敗には数えない。
    private func stopQuery() {
        queryTimer?.cancel(); queryTimer = nil
        queryTask?.cancel(); queryTask = nil
        query.abort()
    }

    // MARK: - 自分の在席

    private func pumpHeartbeat() {
        heartbeatTimer?.cancel(); heartbeatTimer = nil
        guard started, !stopped else { return }
        guard online else {
            // 回線が戻るまで送らない。「アクティブに変更」の待ちには失敗を返す。
            resumeForcedWaiters(false)
            return
        }
        let now = self.now()
        let forced = heartbeat.forced
        if let remaining = heartbeat.start(at: now) {
            sendHeartbeat(remaining: remaining, at: now, forced: forced)
        } else if heartbeat.halted {
            // この端末の送信が止まった。ほかの端末が動いているかもしれないので、自分の点は不明にする。
            // 「アクティブに変更」の待ちには、送れなかったことを返す。
            resumeForcedWaiters(false)
            forgetOwnPresence()
        }
        guard let at = heartbeat.nextAttempt(after: now) else { return }
        let delay = max(0.05, at.timeIntervalSince(now))
        heartbeatTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            self?.pumpHeartbeat()
        }
    }

    private func sendHeartbeat(remaining: Int, at startedAt: Date, forced: Bool) {
        beatSequence += 1
        let sequence = beatSequence
        let generation = ownGeneration
        let applied = profilesApplied
        let epoch = heartbeatEpoch
        let waiters = forced ? forcedWaiters : []
        if forced { forcedWaiters = [] }
        let client = self.client
        heartbeatTask = Task { [weak self] in
            var answer: HeartbeatReply?
            var failure: (any Error)?
            // 定期の送信は、認証を待つ間に 90 秒の期限が切れていたら（その後に本人の操作がなければ）、送らない。
            // 送らなかった送信は失敗として扱い、次の判定で止める（次の操作まで送らない）。「アクティブに変更」の送信は
            // 前の成功からの 90 秒では止めない。送らなかった定期の送信は、待っている「アクティブに変更」の結果に使わない
            // （その結果は、続けて送る即時送信のもの）。
            // 送る残り秒数も送る直前に数え直す（待つ間に本人が操作していれば、その操作から 60 分）。
            let remainingNow: @MainActor @Sendable () -> Int? = { [weak self] in
                guard let self, !self.stopped, epoch == self.heartbeatEpoch,
                      let seconds = self.heartbeat.remainingBeforeSend(at: self.now()) else { return nil }
                self.sentRemaining = (sequence, seconds, self.now())
                return seconds
            }
            do { answer = try await client.sendHeartbeat(remainingSeconds: remainingNow) } catch { failure = error }
            guard let self, !self.stopped, epoch == self.heartbeatEpoch else {
                waiters.forEach { $0.resume(returning: false) }
                return
            }
            heartbeatTask = nil
            if let failure, case ZooError.expiredSession = failure { onExpiredSession?() }
            // サーバーの延長は、認証を待った後に要求が届いてから数える。端末の期限も、実際に送った時刻から数える
            // （送信を始めた時刻と応答を処理した時刻の間に収める）。
            // 送った後に失敗したら、送る直前の時刻を使う（送らなかった・認証の前に失敗したなら、送信を始めた時刻）。
            let sentRecord = sentRemaining.flatMap { $0.sequence == sequence ? $0 : nil }
            let sentAt = (answer?.sentAt ?? sentRecord?.at).map { min(max($0, startedAt), self.now()) } ?? startedAt
            // 送信から 90 秒を過ぎて届いた成功は、サーバーの期限がもう切れているので、アクティブに戻さない。
            // 成功した送信の時刻は、期限と再送の判定に残す（期限が切れていれば、次の操作まで送らない）。
            let succeeded = failure == nil
            let accepted = succeeded && self.now().timeIntervalSince(sentAt) <= HeartbeatSchedule.lease
            let sent = sentRecord?.seconds ?? remaining
            let wasForced = heartbeat.forced
            heartbeat.finish(sentAt: sentAt, ok: succeeded)
            // 予約した即時送信（「アクティブに変更」など）より後に実際に送れた成功で、その即時送信を済ませたか。
            let satisfiedForced = wasForced && !heartbeat.forced
            // 失敗したら、確かめられない自動判定のランプを消す（手動の離席と、送った後に取り込んだ本人のプロフィールは保つ）。
            // 消す前に読み始めた取得の自動判定の在席でも戻さない。
            if !succeeded, applied == profilesApplied, own.manualAway != true {
                lampClears += 1
                if own.presence != nil { own.presence = nil }
            }
            if accepted {
                // 送った後に本人の設定を保存していたら、応答を表示に使わない。どの経路（取得・保存の応答・409）でも
                // 送った後に本人のプロフィールを取り込んでいたら、その手動の設定を保ち、応答の手動の離席で戻さない
                // （送る前の設定に基づく応答かもしれないため）。取り込んだ設定と応答のどちらも自動判定なら、
                // 応答の実効の在席はその取得より後の書き込みなので、ランプにだけ使う。
                // 送った延長（`remaining_seconds` と 90 秒の短い方）が切れた後に届いた応答は、自分の点と手動の設定に使わない
                // （本人の操作は端末の無操作の期限だけを延ばし、サーバーの延長は変わらない）。
                let live = self.now().timeIntervalSince(sentAt) < min(Double(sent), HeartbeatSchedule.lease)
                if sequence == beatSequence, generation != ownGeneration, live, satisfiedForced, let answer, applyLampOnly(answer) {
                    // 送信中に「アクティブに変更」を保存し、その後に実際に送れた成功で即時送信を済ませた。応答は保存より後の
                    // サーバーの状態なので、取り込んだ設定と応答のどちらも自動判定ならランプに使う（即時送信の結果を表示にも出す）。
                    beatsAccepted += 1
                } else if sequence == beatSequence, generation == ownGeneration, let answer {
                    if !live {
                        // 送った後に本人のプロフィールを取り込んでいなければ、切れた自動判定のランプを不明にする（手動の離席は保つ）。
                        // 消した後は、その前に読み始めた取得の自動判定の在席でも戻さない。
                        if applied == profilesApplied, own.manualAway != true {
                            lampClears += 1
                            if own.presence != nil { own.presence = nil }
                        }
                    } else if applied == profilesApplied {
                        applyHeartbeat(answer)
                        beatsAccepted += 1
                    } else if applyLampOnly(answer) {
                        // 取得済みの自動判定を上書きするのは、延長がまだ切れていないときだけ（切れた後に読んだ自動の離席を戻さない）。
                        beatsAccepted += 1
                    }
                }
                // 表示に使わなかった応答は `beatsAccepted` に数えない（読み始めた取得の在席と手動の離席を、使わなかった応答のために捨てない）。
            }
            waiters.forEach { $0.resume(returning: accepted) }
            // 「アクティブに変更」の後に実際に送れた成功なら、予約した即時送信は送らず、その結果を待っている操作へ返す。
            if !heartbeat.forced, !forcedWaiters.isEmpty { resumeForcedWaiters(accepted) }
            pumpHeartbeat()
        }
    }

    /// 手動の離席は応答の `presence`（手動で離席にしているときだけ away。どの端末からでも）だけで決める。
    /// ランプは `effective_presence`（ない旧サーバーでは `presence`）にする。`effective_presence` だけの away は、
    /// 行ロックを待つ間に延長が切れた自動の離席なので、手動の離席にしない（メニューを「アクティブに変更」にしない）。
    private func applyHeartbeat(_ reply: HeartbeatReply) {
        var next = own
        if let lamp = reply.lamp { next.presence = lamp }
        if let manualAway = reply.manualAway { next.manualAway = manualAway }
        if next != own { own = next }
    }

    /// 送った後に本人のプロフィールを取り込んでいたときの応答。取り込んだ設定と応答のどちらも自動判定のときだけ、ランプを応答の実効の在席にする。
    /// 応答を表示に使ったら `true`。
    private func applyLampOnly(_ reply: HeartbeatReply) -> Bool {
        guard own.manualAway == false, reply.manualAway == false, let lamp = reply.lamp else { return false }
        if own.presence != lamp { own.presence = lamp }
        return true
    }

    /// 本人のランプを不明にする（回線の切断・送信の停止（無操作 60 分・90 秒の失効）・最後のシーンの切断）。
    /// 消した後は、それより前に読み始めた取得の自動判定の在席でランプを戻さない（手動の設定と通知の一時停止は使う）。
    private func forgetOwnPresence() {
        lampClears += 1
        guard own.manualAway != true, own.presence != nil else { return }
        own.presence = nil
    }

    /// 「アクティブに変更」の保存の後、送信中の heartbeat の完了を待ってから、この端末から直ちに送る。
    /// 操作は押したとき（保存の前）に 1 回だけ記録済みなので、ここでは数え直さない。今の期限で送れるかを判定し、
    /// 保存を待つ間に送信が止まっていたら（最後の成功から 90 秒）、次の操作まで送らない。
    /// `requestedAt` は即時送信を頼んだ時刻（保存の応答の後。送信中の要求を待つ前）。期限はこの時刻で判定する。
    private func reportNow(requestedAt: Date? = nil, overridingHalt: Bool = false) async -> Bool {
        guard started, !stopped else { return false }
        // 保存の応答が回線の切断後に届いたら、即時送信は予約しない（回線が戻ったら、通常の間隔と期限で送る）。
        guard online else { return false }
        // 止まっていない間に限り予約する。期限はこの要求の時刻で判定し、送信中の要求を待つ間に切れても送る。
        // 期限が切れていたら予約せず、送信を止める（自分の点も不明にする）。
        guard heartbeat.forceIfRunning(at: requestedAt ?? now(), overridingHalt: overridingHalt) else {
            pumpHeartbeat()
            return false
        }
        return await withCheckedContinuation { continuation in
            forcedWaiters.append(continuation)
            pumpHeartbeat()
        }
    }

    private func resumeForcedWaiters(_ value: Bool) {
        let waiters = forcedWaiters
        forcedWaiters = []
        waiters.forEach { $0.resume(returning: value) }
    }

    // MARK: - 本人の設定

    /// 本人のプロフィールを読み始める。結果は `receive(_:from:)` に渡す。
    func beginProfileRead() -> ProfileRead {
        ProfileRead(generation: ownGeneration, beats: beatsAccepted, lampClears: lampClears)
    }

    /// 読んだ本人のプロフィールを反映する。表示している設定より古い版は使わない。読み始めた後に保存していたら、表示している設定より
    /// 新しい版のときだけ使う（保存の応答より後の、ほかの端末の変更。docs/request-design.md の iOS の在席の行）。
    /// 読み始めた後に表示に使った heartbeat があれば、その在席を保つ。読み始めた後に本人のランプを消していたら、自動判定の在席では戻さない。
    func receive(_ profile: OwnProfile, from read: ProfileRead) {
        guard !stopped, !isOlder(profile) else { return }
        // 読み始めた後に保存していても、表示している設定より新しい版なら使う（保存の応答より後の、ほかの端末の変更）。
        guard read.generation == ownGeneration || isNewer(profile) else { return }
        // 回線のない間と、読み始めた後に本人のランプを消していた（回線の切断・送信の停止・シーンの切断・heartbeat の失敗）ときは、
        // 取得の自動判定の在席をランプに出さない（消す前の値かもしれない）。手動の設定と通知の一時停止は使う。
        apply(profile, keepPresence: read.beats != beatsAccepted, keepLamp: !online || read.lampClears != lampClears,
              newer: isNewer(profile))
    }

    /// ほかの経路で届いた本人のプロフィール（ステータスの保存の応答や 409）。表示している設定より古い版なら使わない。
    /// 回線のない間に届いたら（切断の前に送った保存の応答）、自動判定の在席でランプを戻さない（手動の設定・通知の一時停止・版は使う）。
    @discardableResult
    func adopt(_ profile: OwnProfile) -> Bool {
        guard !stopped, !isOlder(profile) else { return false }
        ownGeneration += 1
        apply(profile, keepPresence: false, keepLamp: !online)
        return true
    }

    /// タイムゾーンの保存の応答（保存後の本人のプロフィール全体）。在席を変えない保存なので、送っている heartbeat の応答は捨てない。
    /// ただし、表示している設定より新しい版で手動の設定が変わっていたら（その間にほかの端末で保存した）、それより前に送った heartbeat の
    /// 応答は古い設定からの答えなので捨てる（`adopt`）。手動の設定が同じなら、在席は保ち、通知の一時停止と版だけを使う。
    func adoptZoneSave(_ profile: OwnProfile) {
        guard !stopped, isNewer(profile) else { return }
        if let shown = own.manualAway, shown != profile.manualAway {
            adopt(profile)
            return
        }
        apply(profile, keepPresence: true, keepLamp: !online)
    }

    private func isNewer(_ profile: OwnProfile) -> Bool {
        guard let rev = profile.rev else { return false }
        guard let settingsRev else { return true }
        return rev > settingsRev
    }

    private func isOlder(_ profile: OwnProfile) -> Bool {
        guard let rev = profile.rev, let settingsRev else { return false }
        return rev < settingsRev
    }

    /// `keepPresence`: 読み始めた後に受理された heartbeat の在席と手動の離席（ほかの端末の変更を含む）を保つ。
    /// `keepLamp`: 自動判定の在席でランプを変えない（回線が切れてランプを消した後に届いた、それより前に読み始めた取得）。
    /// `newer`: 表示している設定より新しい版。読み始めた後に heartbeat を表示に使っていても、手動の設定が違えば採用する
    /// （heartbeat には版がなく、新しい版の手動の設定を隠さない。自動判定の在席の保護とは分ける）。
    private func apply(_ profile: OwnProfile, keepPresence: Bool, keepLamp: Bool = false, newer: Bool = false) {
        var next = own
        let newerManual = newer && next.manualAway != profile.manualAway
        if !keepPresence || next.manualAway == nil || newerManual {
            // この端末が送っていない間（シーンの切断後や、期限を過ぎて送信を止めた後）は、自動判定の在席を出さない（手動の離席は出す）。
            if profile.manualAway {
                next.presence = profile.presence
            } else if !keepLamp {
                next.presence = started && !heartbeat.halted ? profile.presence : nil
            } else if next.manualAway == true {
                // ランプを消した後に手動の離席が終わった。終わった手動の離席の away を残さず、不明にする
                // （消す前に読み始めた取得の自動判定の在席は出さない）。
                next.presence = nil
            }
            next.manualAway = profile.manualAway
        }
        next.dndUntil = profile.dndUntil
        next.profileKnown = true
        // 表示する設定と、その版をそろえる（版を返さないサーバーでは版を持たない）。
        settingsRev = profile.rev
        profilesApplied += 1
        if next != own { own = next }
        refreshNotificationPause()
    }

    /// 画面が本人の設定を示した時点の版（本人メニューを開いたとき・ボタンを描いたとき）。保存の `base_rev` に送る。
    struct ShownSettings: Equatable, Sendable {
        fileprivate let rev: Int64?
    }

    /// 今表示している本人の設定の版。メニューを開いたときに記録し、その中の操作に渡す。
    func shownSettings() -> ShownSettings { ShownSettings(rev: settingsRev) }

    /// 本人の設定を保存する。`shown`（操作を選んだ画面が示していた設定の版。なければ今表示している設定の版）を `base_rev` に添え
    /// （名簿で進んだ版ではない）、保存後の版を本人の記録へ渡す。メニューを開いた後に別の端末の変更を読み直していたら、
    /// 開いた時点の版を送るので 409 になり、新しい設定を黙って上書きしない。
    /// 409 なら保存せず、返ったサーバーの今の本人のプロフィールを表示する。成功・409 とも、表示している設定より古い版は表示に使わない。
    private func save(_ body: [String: JSONValue], shown: ShownSettings? = nil) async -> SaveResult {
        // 本人のプロフィールを読むまでは保存しない（表示している設定の版を base_rev に添えられないため）。
        guard !stopped, !saving, own.profileKnown else { return .failed }
        saving = true
        onSaving?(true)
        defer {
            saving = false
            onSaving?(false)
        }
        var body = body
        let baseRev: Int64? = if let shown { shown.rev } else { settingsRev }
        if let baseRev { body["base_rev"] = .number(Double(baseRev)) }
        do {
            let profile = try await client.updateOwnPresence(body)
            guard !stopped else { return .failed }
            // 応答を待つ間に新しい版を表示していたら（ほかの経路の応答や 409）、遅れた応答で表示と版を戻さない。
            lastSaveAdopted = adopt(profile)
            onProfileSaved?(profile)
            return .saved
        } catch let conflict as ProfileConflict {
            guard !stopped else { return .failed }
            adopt(conflict.profile)
            onProfileConflict?(conflict.profile)
            return .conflict
        } catch {
            if case ZooError.expiredSession = error, !stopped { onExpiredSession?() }
            return (error as? URLError)?.code == .timedOut ? .timedOut : .failed
        }
    }

    /// 手動の離席（`true`）、または自動判定への復帰（「アクティブに変更」）。復帰はこの操作を起点に 60 分を数え直し、
    /// この端末から直ちに heartbeat を送る。
    func setManualAway(_ away: Bool, shown: ShownSettings? = nil) async -> SaveResult {
        if away { return await save(["presence": .string("away")], shown: shown) }
        // ボタンに触れた時点の操作（画面の操作の検知が先に受け取る）が送信を再開していたら、その送信を使う。
        let resumed = resumedAt
        resumedAt = nil
        // 押したときに 1 回だけ操作として記録する（保存の応答の時刻は操作に数えない）。ここでは送らない。
        noteActivity()
        // 操作を始めた時点の本人の設定。保存の応答だけを採用し、ほかの設定を取り込んでいなければ、その後の表示の基準にする。
        let before = profilesApplied
        let result = await save(["presence": .string("auto")], shown: shown)
        guard result == .saved else { return result }
        let baseline: Int? = lastSaveAdopted && profilesApplied == before + 1 ? profilesApplied : nil
        let reported = if let resumed { await reportAfterResume(since: resumed, baseline: baseline) } else { await reportNow() }
        return reported ? .saved : .savedWithoutReport
    }

    /// 「アクティブに変更」の保存の後に、タップ 1 回で heartbeat を 1 回だけ送る。止まっていた送信を、ボタンに触れた
    /// 時点の操作（`began`）が再開していたので、その送信の結果を待って使い、重ねて送らない。使えなければ `reportNow` で送る。
    /// `baseline` は保存の応答を採用した時点の本人の設定（採用できなかった、またはほかの設定を取り込んでいたら `nil`）。
    private func reportAfterResume(since began: Date, baseline: Int?) async -> Bool {
        // 即時送信を頼んだ時刻。送信中の要求の結果を待つ間に期限が切れても、この時刻で判定して送る。
        let requested = now()
        let epoch = heartbeatEpoch
        let haltedAtRequest = heartbeat.halted
        guard let attempt = heartbeat.lastAttempt, attempt >= began else { return await reportNow(requestedAt: requested) }
        if heartbeat.inFlight, let task = heartbeatTask { await task.value }
        // 待つ間に回線が切れた・シーンが切れた（送信を取り消した）なら、切断前の要求で送らない。
        guard started, !stopped, online, epoch == heartbeatEpoch else { return false }
        if let success = heartbeat.lastSuccess, success >= began, !heartbeat.lapsed(at: now()) {
            // 保存の応答を採用できなかった（より新しい設定を先に取り込んでいた）か、待つ間に新しい本人の設定
            // （ほかの端末の手動の離席など）を取り込んでいたら、この操作から表示を書き戻さない。
            guard let baseline, profilesApplied == baseline else { return true }
            // 自動判定に戻した後で、タップの後に送った heartbeat が受理されているので、アクティブと表示する
            // （その応答は保存の前に届いたかもしれないので、応答の在席はそのまま使わない）。
            applyHeartbeat(HeartbeatReply(presence: .active))
            return true
        }
        // 頼んだ時点で止まっていなければ、待つ間に期限で止めていても、頼んだ時刻で判定して送る。
        return await reportNow(requestedAt: requested, overridingHalt: !haltedAtRequest)
    }

    /// 通知を `pause` の長さだけ止める。`nil` なら再開する。在席とステータスは変えない。
    /// `shown` はメニューを開いた時点の設定の版（`shownSettings()`）。
    func pauseNotifications(_ pause: NotificationPause?, shown: ShownSettings? = nil) async -> SaveResult {
        await pauseNotifications(until: pause?.until(now()), shown: shown)
    }

    /// 通知を `until` まで止める。`nil` なら再開する。
    func pauseNotifications(until: Date?, shown: ShownSettings? = nil) async -> SaveResult {
        await save(["dnd_until": until.map { .string($0.ISO8601Format()) } ?? .null], shown: shown)
    }

    /// 期限を過ぎた一時停止を消し、次の期限にタイマーを 1 つだけ合わせる（復帰時にも呼ぶ）。
    private func refreshNotificationPause() {
        dndTimer?.cancel(); dndTimer = nil
        guard !stopped, let until = own.dndUntil else { return }
        let left = until.timeIntervalSince(now())
        guard left > 0 else {
            own.dndUntil = nil
            return
        }
        dndTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(left + 0.05)) } catch { return }
            self?.refreshNotificationPause()
        }
    }

    // MARK: - 相手の在席

    /// `userID` のランプを表示する間、在席を読み続ける。表示を終えたら、同じ `channelID` で `release` を呼ぶ。
    func retain(_ userID: String, channelID: String?) {
        guard userID != self.userID, !stopped else { return }
        targetOrder += 1
        if var target = targets[userID] {
            let before = target.channelID
            target.registrations.append(channelID)
            target.order = targetOrder
            targets[userID] = target
            if target.channelID != before { channelChanged(userID) }
            return
        }
        targets[userID] = Target(registrations: [channelID], order: targetOrder, generation: targetOrder)
        // 一覧の行が続けて現れる間は、少し待ってまとめて読む。
        pumpQuery(startNow: false)
    }

    func release(_ userID: String, channelID: String?) {
        guard var target = targets[userID], let index = target.registrations.firstIndex(of: channelID) else { return }
        let before = target.channelID
        target.registrations.remove(at: index)
        guard !target.registrations.isEmpty else {
            targets[userID] = nil
            // 次に表示したときに古い値を見せない。照会済みの対象からも外し、再び表示したら（前回の照会から 5 秒空けて）読み直す。
            if others[userID] != nil { others[userID] = nil }
            query.forget(userID)
            return
        }
        if let channelID, !target.registrations.contains(channelID) { target.unshared[channelID] = nil }
        targets[userID] = target
        if target.channelID != before { channelChanged(userID) }
    }

    /// 照会に使うチャンネルが変わった。前のチャンネルで読んだ値は使わず、読み直す。
    private func channelChanged(_ userID: String) {
        if others[userID] != nil { others[userID] = nil }
        pumpQuery(startNow: false)
    }

    /// 照会する相手（最近表示した順に、上限まで）。
    private var chosenTargets: [PresenceTarget] {
        targets.sorted { $0.value.order > $1.value.order }
            .prefix(PresenceQuerySchedule.limit)
            .map { PresenceTarget(userID: $0.key, channelID: $0.value.channelID) }
    }

    private func pumpQuery(startNow: Bool = true) {
        queryTimer?.cancel(); queryTimer = nil
        guard started, !stopped, foreground, online else { return }
        let now = self.now()
        if startNow {
            let chosen = chosenTargets
            if let sequence = query.start(at: now, targets: chosen) { runQuery(sequence, chosen) }
        }
        guard let due = query.due(for: chosenTargets) else { return }
        let delay = max(startNow ? 0.05 : 0.3, due.timeIntervalSince(now))
        queryTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            self?.pumpQuery()
        }
    }

    private func runQuery(_ sequence: Int, _ chosen: [PresenceTarget]) {
        let client = self.client
        // 照会を始めた時点の登録の世代。応答までに表示が外れて登録し直した相手には、この応答を使わない。
        let generations = targets.mapValues(\.generation)
        queryTask = Task { [weak self] in
            var result: [String: Presence]?
            var failure: (any Error)?
            do { result = try await client.queryPresence(chosen) } catch { failure = error }
            // 取り消した照会（非表示・切断・サインアウト）の応答は使わない。
            guard let self, !self.stopped, self.query.finish(at: self.now(), sequence: sequence, ok: result != nil) else { return }
            queryTask = nil
            if let failure, case ZooError.expiredSession = failure { onExpiredSession?() }
            let asked = Set(chosen.map(\.userID))
            // 今は表示していない相手と、上限から外れた相手は不明にする。照会の後にチャンネルが変わった相手も、
            // 前のチャンネルで読んだ値は使わない。失敗したら、古い値より不明を示す。
            var next = others.filter { targets[$0.key] != nil && asked.contains($0.key) }
            for target in chosen {
                // 照会したチャンネルで相手が省かれた（もう共有していない）。表示中のほかの共有チャンネルがあれば、
                // 次の照会をそのチャンネルで行う（照会済みの組と違うので、前回の開始から 5 秒後に読み直す）。
                if let result, let channelID = target.channelID, var current = targets[target.userID],
                   current.channelID == channelID, current.generation == generations[target.userID] {
                    if result[target.userID] == nil {
                        leftOutCount += 1
                        current.unshared[channelID] = leftOutCount
                        // 表示中のチャンネルがすべて相手を省いたら、追加の照会はせず、次の定期の照会で
                        // 省かれたのが最も前のチャンネルを試す。
                        if let next = current.channelID, current.unshared[next] != nil {
                            query.assumeAsked(PresenceTarget(userID: target.userID, channelID: next))
                        }
                    } else {
                        current.unshared[channelID] = nil
                    }
                    targets[target.userID] = current
                }
                if let presence = result?[target.userID], let current = targets[target.userID], current.channelID == target.channelID,
                   current.generation == generations[target.userID] {
                    next[target.userID] = presence
                } else {
                    next[target.userID] = nil
                }
            }
            if next != others { others = next }
            pumpQuery()
        }
    }
}
