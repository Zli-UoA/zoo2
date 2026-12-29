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

    let userID: String
    @ObservationIgnored private let client: any PresenceClient
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var heartbeat = HeartbeatSchedule()
    @ObservationIgnored private var query = PresenceQuerySchedule()
    @ObservationIgnored private var targets: [String: Target] = [:]
    @ObservationIgnored private var targetOrder = 0
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var foreground = false
    @ObservationIgnored private var heartbeatTimer: Task<Void, Never>?
    @ObservationIgnored private var queryTimer: Task<Void, Never>?
    @ObservationIgnored private var dndTimer: Task<Void, Never>?
    /// 「アクティブに変更」の直後の送信の結果を待つ呼び出し。
    @ObservationIgnored private var forcedWaiters: [CheckedContinuation<Bool, Never>] = []
    /// 最新の heartbeat の番号。古い応答の在席は表示しない。
    @ObservationIgnored private var beatSequence = 0
    /// 本人の設定を保存するたびに進める。保存より前に送った heartbeat や取得の応答で上書きしない。
    @ObservationIgnored private var ownGeneration = 0
    /// 受理された heartbeat の数。本人のプロフィールを読み始めた後に受理されていれば、その在席を優先する。
    @ObservationIgnored private var beatsAccepted = 0

    private struct Target {
        var channelID: String?
        var refs: Int
        /// 最後に表示した順番。上限を超えたときは、最近表示した相手を優先する。
        var order: Int
    }

    /// 本人のプロフィールを読み始めた時点の状態（`beginProfileRead()`）。
    struct ProfileRead: Sendable {
        fileprivate let generation: Int
        fileprivate let beats: Int
    }

    /// 本人メニューの保存の結果。
    enum SaveResult: Equatable, Sendable {
        case saved
        /// 自動判定には戻したが、この端末から在席を更新できなかった。
        case savedWithoutReport
        case failed
    }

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

    /// シーンの状態が変わった（`scenePhase`）。前面に来たら開いた操作として数え、相手の照会を再開する。
    /// 前面を離れたら相手の照会だけを止める。自分の送信は、OS が実行を許す間だけ続く。
    func sceneChanged(active: Bool) {
        guard !stopped else { return }
        started = true
        foreground = active
        guard active else {
            queryTimer?.cancel(); queryTimer = nil
            return
        }
        refreshNotificationPause()
        recordActivity()
        query.wake()
        pumpQuery()
    }

    /// 最後のシーンが切断された。次に開かれるまで送らない。
    func sceneDisconnected() {
        guard !stopped else { return }
        foreground = false
        heartbeatTimer?.cancel(); heartbeatTimer = nil
        queryTimer?.cancel(); queryTimer = nil
        heartbeat = HeartbeatSchedule()
        forgetOwnPresence()
    }

    /// 本人の操作（タップ・スクロール・キー入力）。止めていた送信は、この操作で直ちに再開する。
    func recordActivity() {
        guard started, !stopped else { return }
        if heartbeat.input(at: now()) || heartbeatTimer == nil { pumpHeartbeat() }
    }

    /// サインアウト・アカウント切替。以後の応答は捨てる。
    func shutdown() {
        stopped = true
        heartbeatTimer?.cancel(); heartbeatTimer = nil
        queryTimer?.cancel(); queryTimer = nil
        dndTimer?.cancel(); dndTimer = nil
        resumeForcedWaiters(false)
        targets = [:]
        others = [:]
        own = OwnPresence()
    }

    // MARK: - 自分の在席

    private func pumpHeartbeat() {
        heartbeatTimer?.cancel(); heartbeatTimer = nil
        guard started, !stopped else { return }
        let now = self.now()
        let forced = heartbeat.forced
        if let remaining = heartbeat.start(at: now) {
            sendHeartbeat(remaining: remaining, at: now, forced: forced)
        } else if heartbeat.halted {
            // この端末の送信が止まった。ほかの端末が動いているかもしれないので、自分の点は不明にする。
            forgetOwnPresence()
        }
        guard let at = heartbeat.nextAttempt(after: now) else { return }
        let delay = max(0.05, at.timeIntervalSince(now))
        heartbeatTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            self?.pumpHeartbeat()
        }
    }

    private func sendHeartbeat(remaining: Int, at sentAt: Date, forced: Bool) {
        beatSequence += 1
        let sequence = beatSequence
        let generation = ownGeneration
        let waiters = forced ? forcedWaiters : []
        if forced { forcedWaiters = [] }
        Task { [weak self] in
            guard let self else { return }
            var answer: Presence?
            var ok = false
            do {
                answer = try await client.sendHeartbeat(remainingSeconds: remaining)
                ok = true
            } catch {
                if case ZooError.expiredSession = error, !stopped { onExpiredSession?() }
            }
            guard !stopped else {
                waiters.forEach { $0.resume(returning: false) }
                return
            }
            heartbeat.finish(sentAt: sentAt, ok: ok)
            if ok {
                beatsAccepted += 1
                if sequence == beatSequence, generation == ownGeneration, let answer { applyHeartbeat(answer) }
            }
            waiters.forEach { $0.resume(returning: ok) }
            pumpHeartbeat()
        }
    }

    /// heartbeat が離席を返すのは、手動で離席にしているとき（どの端末からでも）だけ。
    private func applyHeartbeat(_ presence: Presence) {
        var next = own
        next.presence = presence
        next.manualAway = presence == .away
        if next != own { own = next }
    }

    private func forgetOwnPresence() {
        guard own.manualAway != true, own.presence != nil else { return }
        own.presence = nil
    }

    /// 「アクティブに変更」の後、送信中の heartbeat の完了を待ってから、この端末から直ちに送る。
    private func reportNow() async -> Bool {
        guard started, !stopped else { return false }
        return await withCheckedContinuation { continuation in
            forcedWaiters.append(continuation)
            heartbeat.wake(at: now())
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
        ProfileRead(generation: ownGeneration, beats: beatsAccepted)
    }

    /// 読んだ本人のプロフィールを反映する。読み始めた後に保存していたら捨て、読み始めた後に受理された heartbeat があれば、その在席を保つ。
    func receive(_ profile: OwnProfile, from read: ProfileRead) {
        guard !stopped, read.generation == ownGeneration else { return }
        apply(profile, keepPresence: read.beats != beatsAccepted)
    }

    private func apply(_ profile: OwnProfile, keepPresence: Bool) {
        var next = own
        if !keepPresence { next.presence = profile.presence }
        next.manualAway = profile.manualAway
        next.dndUntil = profile.dndUntil
        if next != own { own = next }
        refreshNotificationPause()
    }

    private func save(_ body: [String: JSONValue]) async -> Bool {
        guard !stopped, !saving else { return false }
        saving = true
        defer { saving = false }
        do {
            let profile = try await client.updateOwnPresence(body)
            guard !stopped else { return false }
            ownGeneration += 1
            apply(profile, keepPresence: false)
            return true
        } catch {
            if case ZooError.expiredSession = error, !stopped { onExpiredSession?() }
            return false
        }
    }

    /// 手動の離席（`true`）、または自動判定への復帰（「アクティブに変更」）。復帰はこの操作を起点に 60 分を数え直し、
    /// この端末から直ちに heartbeat を送る。
    func setManualAway(_ away: Bool) async -> SaveResult {
        guard await save(["presence": .string(away ? "away" : "auto")]) else { return .failed }
        if away { return .saved }
        return await reportNow() ? .saved : .savedWithoutReport
    }

    /// 通知を `pause` の長さだけ止める。`nil` なら再開する。在席とステータスは変えない。
    func pauseNotifications(_ pause: NotificationPause?) async -> Bool {
        await pauseNotifications(until: pause?.until(now()))
    }

    /// 通知を `until` まで止める。`nil` なら再開する。
    func pauseNotifications(until: Date?) async -> Bool {
        await save(["dnd_until": until.map { .string($0.ISO8601Format()) } ?? .null])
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

    /// `userID` のランプを表示する間、在席を読み続ける。表示を終えたら `release` を呼ぶ。
    func retain(_ userID: String, channelID: String?) {
        guard userID != self.userID, !stopped else { return }
        targetOrder += 1
        if var target = targets[userID] {
            target.refs += 1
            target.order = targetOrder
            if let channelID { target.channelID = channelID }
            targets[userID] = target
            return
        }
        targets[userID] = Target(channelID: channelID, refs: 1, order: targetOrder)
        // 一覧の行が続けて現れる間は、少し待ってまとめて読む。
        pumpQuery(startNow: false)
    }

    func release(_ userID: String) {
        guard var target = targets[userID] else { return }
        target.refs -= 1
        if target.refs > 0 {
            targets[userID] = target
            return
        }
        targets[userID] = nil
        // 次に表示したときに古い値を見せない。
        if others[userID] != nil { others[userID] = nil }
    }

    /// 照会する相手（最近表示した順に、上限まで）。
    private var chosenTargets: [PresenceTarget] {
        targets.sorted { $0.value.order > $1.value.order }
            .prefix(PresenceQuerySchedule.limit)
            .map { PresenceTarget(userID: $0.key, channelID: $0.value.channelID) }
    }

    private func pumpQuery(startNow: Bool = true) {
        queryTimer?.cancel(); queryTimer = nil
        guard started, !stopped, foreground else { return }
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
        Task { [weak self] in
            guard let self else { return }
            var result: [String: Presence]?
            do { result = try await client.queryPresence(chosen) } catch {
                if case ZooError.expiredSession = error, !stopped { onExpiredSession?() }
            }
            guard !stopped, query.finish(at: now(), sequence: sequence, ok: result != nil) else { return }
            let asked = Set(chosen.map(\.userID))
            // 今は表示していない相手と、上限から外れた相手は不明にする。失敗したら、古い値より不明を示す。
            var next = others.filter { targets[$0.key] != nil && asked.contains($0.key) }
            for target in chosen {
                if let presence = result?[target.userID], targets[target.userID] != nil {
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
