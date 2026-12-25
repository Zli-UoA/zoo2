import Foundation
import Observation

/// ホームのタイムライン。Web（`HomeScreen`）・Android（`HomeTimeline`）と同じ取得の規則に従う。
///
/// - 先頭は 50 件。過去は `before` のカーソルで 50 件ずつ、末尾 10 件に近づいたら直列に先読みする。
///   最終ページ・エラー・非表示では自動の取得を止め、失敗したあとは明示的な再試行まで再開しない。
/// - ライブ通知（`/api/home/live`、通知の画面と 1 本を共有）と表示範囲の移動による再確認は、
///   5 秒間隔の同じゲートにまとめる。ライブ通知では先頭 50 件を取り、含まれない表示中の行（最大 100 件）を
///   `POST /api/home/entries` で一括で確かめる。表示範囲の移動だけなら先頭を取り直さない。
/// - 画面が見えていない間（ほかのタブ・バックグラウンド）は、ライブ通知の購読も再取得もしない。
@Observable @MainActor
final class HomeStore {
    static let pageSize = 50
    static let prefetchDistance = 10
    static let viewportLimit = 100

    private let client: any HomeClient
    private let live: HomeLiveHub?
    private let defaults: UserDefaults?
    private let selectionKey: String
    private let gateInterval: Duration

    private(set) var timeline: HomeTimelineKind
    private(set) var posts: [HomePost] = []
    private(set) var loading = true
    private(set) var refreshing = false
    private(set) var loadingOlder = false
    private(set) var hasMore = false
    private(set) var error = false
    private(set) var viewportError = false
    private(set) var olderError = false
    /// 先頭から離れて読んでいる間に届いた新着の件数。
    private(set) var newPostCount = 0
    @ObservationIgnored var onExpiredSession: (() -> Void)?

    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var olderTask: Task<Void, Never>?
    @ObservationIgnored private var deferredRefresh = false
    @ObservationIgnored private var headRequested = true
    @ObservationIgnored private var visibleIDs: [String] = []
    @ObservationIgnored private var validatedIDs: Set<String> = []
    @ObservationIgnored private var lastHead: [HomePost] = []
    @ObservationIgnored private(set) var atTop = true
    // 5 秒のゲート
    @ObservationIgnored private var lastRun: ContinuousClock.Instant?
    @ObservationIgnored private var gateTimer: Task<Void, Never>?
    @ObservationIgnored private var gateRunning = false
    @ObservationIgnored private var gateTask: Task<Void, Never>?
    /// 実行中の `run()` の世代。素早く表示し直したとき、前の `run()` の終了処理が新しい方を止めないようにする。
    @ObservationIgnored private var runID = UUID()
    @ObservationIgnored private var gatePending = false
    @ObservationIgnored private var active = false
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var liveNotified = false

    init(client: any HomeClient, userID: String, server: String, live: HomeLiveHub? = nil,
         defaults: UserDefaults? = .standard, gateInterval: Duration = .seconds(5)) {
        self.client = client
        self.live = live
        self.defaults = defaults
        self.gateInterval = gateInterval
        let key = "zoo.home.timeline|\(server)|\(userID)"
        selectionKey = key
        timeline = defaults?.string(forKey: key).flatMap(HomeTimelineKind.init(rawValue:)) ?? .home
    }

    /// 直前に見えていた行（先頭からの移動だけを伝えるときに使う）。
    var visibleEntryIDs: [String] { visibleIDs }

    var canLoadOlder: Bool {
        active && hasMore && !loading && !loadingOlder && refreshTask == nil && !error && !olderError && !posts.isEmpty
    }

    /// 画面が見えている間だけ呼ぶ（`.task`）。取り消されると、ライブ通知の購読とゲートの予約をやめる。
    func run() async {
        guard !closed, !Task.isCancelled else { return }
        let id = UUID()
        runID = id
        active = true
        defer {
            if runID == id { stopRun() }
        }
        requestRefresh(includeHead: true)
        guard let live else {
            while !Task.isCancelled, runID == id { try? await Task.sleep(for: .seconds(3600)) }
            return
        }
        var delay = 2
        while !Task.isCancelled, !closed, runID == id {
            do {
                try await live.observe { [weak self] in
                    guard let self, self.active, self.runID == id else { return }
                    self.liveNotified = true
                    self.requestRefresh(includeHead: true)
                }
            } catch {
                guard !Task.isCancelled, !closed, runID == id else { return }
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
            }
            if liveNotified { delay = 2; liveNotified = false }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard runID == id else { return }
            delay = min(30, delay * 2)
            // 切れている間の変更を取りこぼさない。
            requestRefresh(includeHead: true)
        }
    }

    private func stopRun() {
        active = false
        gateTimer?.cancel()
        gateTimer = nil
        if let gateTask {
            // 予約した取得が始まる前なら取りやめ、戻ったときに待たずに取り直す。
            gateTask.cancel()
            if refreshTask == nil { lastRun = nil }
        }
        gatePending = false
        headRequested = false
        deferredRefresh = false
        // 見えなくなったら取得も止める（切断による失敗を、再試行待ちのエラーとして残さない）。
        if refreshTask != nil || olderTask != nil {
            generation += 1
            refreshTask?.cancel()
            refreshTask = nil
            olderTask?.cancel()
            olderTask = nil
            refreshing = false
            loadingOlder = false
            // 取り終える前に止めたら、戻ったときに待たずに取り直す。
            lastRun = nil
        }
    }

    // MARK: - 5 秒のゲート

    /// ライブ通知・表示範囲の移動による再確認をまとめる。初回はすぐ、以後は前回から 5 秒おきに 1 回だけ取る。
    func requestRefresh(includeHead: Bool) {
        headRequested = headRequested || includeHead
        guard active, !closed else { return }
        if gateRunning { gatePending = true; return }
        guard gateTimer == nil else { return }
        let remaining: Duration = lastRun.map { gateInterval - (ContinuousClock.now - $0) } ?? .zero
        if remaining <= .zero {
            runGate()
        } else {
            gateTimer = Task { [weak self] in
                try? await Task.sleep(for: remaining)
                guard let self, !Task.isCancelled else { return }
                gateTimer = nil
                runGate()
            }
        }
    }

    private func runGate() {
        guard active, !closed else { return }
        lastRun = .now
        gateRunning = true
        let includeHead = headRequested
        headRequested = false
        gateTask = Task { [weak self] in
            // 始まる前に見えなくなったら取らない。
            guard let self else { return }
            if active, !Task.isCancelled { await refresh(retain: true, includeHead: includeHead) }
            gateRunning = false
            gateTask = nil
            if gatePending, active {
                gatePending = false
                requestRefresh(includeHead: false)
            }
        }
    }

    // MARK: - 取得

    /// 引っ張って更新・再試行。先頭から読み直す。
    func reload() async {
        await refresh(retain: false, includeHead: true)
    }

    /// エラーの表示から再試行する。先頭が取れていなければ先頭から、表示範囲の確認だけが失敗したならその範囲だけを取り直す。
    func retry() async {
        await refresh(retain: !error, includeHead: error)
    }

    func refresh(retain: Bool, includeHead: Bool) async {
        guard !closed else { return }
        if retain, olderTask != nil || refreshTask != nil {
            deferredRefresh = true
            headRequested = headRequested || includeHead
            return
        }
        deferredRefresh = false
        if !retain {
            newPostCount = 0
            olderError = false
            // 読み直す前に予約していた再確認は、この取得に含まれるので取りやめる。
            gateTimer?.cancel()
            gateTimer = nil
            gatePending = false
            headRequested = false
            lastRun = .now
        }
        generation += 1
        let version = generation
        refreshTask?.cancel()
        olderTask?.cancel()
        olderTask = nil
        loadingOlder = false
        refreshing = true
        let task = Task { [weak self] in
            guard let self else { return }
            await self.fetch(version: version, retain: retain, includeHead: includeHead)
        }
        refreshTask = task
        await task.value
        guard version == generation else { return }
        loading = false
        refreshing = false
        refreshTask = nil
        if deferredRefresh, active { requestRefresh(includeHead: false) }
    }

    private func fetch(version: Int, retain: Bool, includeHead: Bool) async {
        let current = posts
        let checkIDs = retain ? Array(visibleIDs.prefix(Self.viewportLimit)) : []
        let selected = timeline
        do {
            let fetchHead = includeHead || current.isEmpty
            var fetched: [HomePost]?
            if fetchHead { fetched = try await client.homeTimeline(selected, before: nil) }
            guard version == generation, !Task.isCancelled else { return }
            let head = fetched ?? []
            let complete = fetched != nil && head.count < Self.pageSize
            let headIDs = Set(head.map(\.entryID))
            let missing = complete ? [] : checkIDs.filter { !headIDs.contains($0) }
            var checked: [HomePost] = []
            var checkedSuccessfully = true
            if !missing.isEmpty {
                do { checked = try await client.homeEntries(missing, timeline: selected) } catch {
                    if case ZooError.expiredSession = error { throw error }
                    checkedSuccessfully = false
                }
            }
            guard version == generation, !Task.isCancelled else { return }
            let top = atTop
            if let fetched, retain, !current.isEmpty, !top {
                newPostCount += HomeTimelineMerge.newCount(head: fetched, previous: lastHead.isEmpty ? current : lastHead)
            }
            if fetched != nil {
                lastHead = head
                if top { newPostCount = 0 }
            }
            let rows = retain ? HomeTimelineMerge.merge(
                current: current, head: head,
                checkedIDs: complete ? current.map(\.entryID) : checkedSuccessfully ? checkIDs : [],
                checked: checked, atTop: complete || (fetched != nil && top)
            ) : head
            if rows != posts { posts = rows }
            let currentIDs = Set(current.map(\.entryID))
            if fetched != nil, !retain || complete || current.isEmpty || (top && !head.contains { currentIDs.contains($0.entryID) }) {
                hasMore = head.count == Self.pageSize
            }
            if complete { olderError = false }
            if fetched != nil {
                error = false
                validatedIDs = headIDs
            }
            if checkedSuccessfully { validatedIDs.formUnion(checkIDs) }
            viewportError = !checkedSuccessfully
        } catch {
            guard version == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            self.error = true
        }
    }

    /// 過去の 50 件。末尾に近づいたとき（自動）と「過去の投稿を読む」（再試行）から呼ぶ。
    func loadOlder() {
        guard !closed, refreshTask == nil, olderTask == nil, hasMore || olderError, let tail = posts.last else { return }
        let version = generation
        let cursor = tail.entryID
        let selected = timeline
        loadingOlder = true
        olderTask = Task { [weak self] in
            guard let self else { return }
            do {
                let page = try await client.homeTimeline(selected, before: cursor)
                guard version == generation, !Task.isCancelled else { return }
                let known = Set(posts.map(\.entryID))
                let added = page.filter { !known.contains($0.entryID) }
                posts += added
                validatedIDs.formUnion(page.map(\.entryID))
                hasMore = page.count == Self.pageSize && !added.isEmpty
                olderError = false
            } catch {
                guard version == generation, !Task.isCancelled, !(error is CancellationError) else { return }
                if case ZooError.expiredSession = error { onExpiredSession?() }
                olderError = true
            }
            guard version == generation else { return }
            loadingOlder = false
            olderTask = nil
            if deferredRefresh, active { requestRefresh(includeHead: false) }
        }
    }

    /// 行が表示されたとき。末尾 10 件に入ったら次のページを先読みする。
    func rowAppeared(_ post: HomePost) {
        guard canLoadOlder, let index = posts.lastIndex(where: { $0.entryID == post.entryID }),
              index >= posts.count - Self.prefetchDistance else { return }
        loadOlder()
    }

    /// 表示中の行が変わったとき。確認していない行が入ったら、表示範囲だけを確かめる。
    /// 新着があるまま先頭へ戻ったら、先頭を取り直す。
    func viewport(_ ids: [String], atTop top: Bool) {
        let next = Array(ids.prefix(Self.viewportLimit))
        let returnedToTop = top && !atTop
        atTop = top
        let changed = next != visibleIDs
        visibleIDs = next
        if returnedToTop, newPostCount > 0 {
            requestRefresh(includeHead: true)
        } else if changed, next.contains(where: { !validatedIDs.contains($0) }) {
            requestRefresh(includeHead: false)
        }
    }

    /// 「新しい投稿を見る」。先頭へ戻って取り直す。
    func showNewPosts() async {
        newPostCount = 0
        atTop = true
        await refresh(retain: true, includeHead: true)
    }

    func select(_ value: HomeTimelineKind) async {
        guard !closed else { return }
        guard value != timeline else {
            await reload()
            return
        }
        timeline = value
        defaults?.set(value.rawValue, forKey: selectionKey)
        generation += 1
        refreshTask?.cancel()
        refreshTask = nil
        olderTask?.cancel()
        olderTask = nil
        posts = []
        lastHead = []
        visibleIDs = []
        validatedIDs = []
        atTop = true
        hasMore = false
        error = false
        viewportError = false
        olderError = false
        newPostCount = 0
        loading = true
        loadingOlder = false
        await refresh(retain: false, includeHead: true)
    }

    func shutdown() {
        closed = true
        runID = UUID()
        generation += 1
        refreshTask?.cancel()
        refreshTask = nil
        olderTask?.cancel()
        olderTask = nil
        gateTimer?.cancel()
        gateTimer = nil
        gateTask?.cancel()
        gateTask = nil
        posts = []
    }
}
