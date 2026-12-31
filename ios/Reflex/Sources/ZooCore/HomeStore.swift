import Foundation
import Observation

/// ホーム（ActivityPub）のタイムラインの種類。Web・Android と同じ 3 つ。
public enum HomeTimelineKind: String, Codable, CaseIterable, Identifiable, Sendable {
    case home, local, social

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .home: "ホーム"
        case .local: "ローカル"
        case .social: "ソーシャル"
        }
    }
}

public protocol HomeTimelineEntry: Equatable, Sendable {
    var entryID: String { get }
}

/// ホームのタイムライン。Web（`HomeScreen`）・Android（`HomeTimeline`）と同じ取得の規則に従う。
///
/// - 先頭は 50 件。過去は `before` のカーソルで 50 件ずつ、末尾 10 件に近づいたら直列に先読みする。
///   最終ページ・エラー・非表示では自動の取得を止め、失敗したあとは明示的な再試行まで再開しない。
/// - ライブ通知（`/api/home/live`、通知の画面と 1 本を共有）と表示範囲の移動による再確認は、
///   5 秒間隔の同じゲートにまとめる。ライブ通知では先頭 50 件を取り、含まれない表示中の行（最大 100 件）を
///   `POST /api/home/entries` で一括で確かめる。表示範囲の移動だけなら先頭を取り直さない。
/// - 画面が見えていない間（ほかのタブ・バックグラウンド）は、ライブ通知の購読も再取得もしない。
@Observable @MainActor
public final class HomeStore<Row: HomeTimelineEntry> {
    public static var pageSize: Int { 50 }
    private static var prefetchDistance: Int { 10 }
    private static var viewportLimit: Int { 100 }

    private let loadPage: @MainActor (HomeTimelineKind, String?) async throws -> [Row]
    private let loadEntries: @MainActor ([String], HomeTimelineKind) async throws -> [Row]
    private let live: (any InboxHomeUpdates)?
    private let saveSelection: ((HomeTimelineKind) -> Void)?
    private let gateInterval: Duration

    public private(set) var timeline: HomeTimelineKind
    public private(set) var posts: [Row] = []
    public private(set) var loading = true
    public private(set) var refreshing = false
    public private(set) var loadingOlder = false
    public private(set) var hasMore = false
    public private(set) var error = false
    public private(set) var viewportError = false
    public private(set) var olderError = false
    /// 先頭から離れて読んでいる間に届いた新着の件数。
    public private(set) var newPostCount = 0
    @ObservationIgnored public var onExpiredSession: (() -> Void)?

    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var olderTask: Task<Void, Never>?
    @ObservationIgnored private var deferredRefresh = false
    @ObservationIgnored private var headRequested = true
    @ObservationIgnored private var visibleIDs: [String] = []
    @ObservationIgnored private var validatedIDs: Set<String> = []
    @ObservationIgnored private var lastHead: [Row] = []
    @ObservationIgnored public private(set) var atTop = true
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

    public init(timeline: HomeTimelineKind = .home,
                live: (any InboxHomeUpdates)? = nil, gateInterval: Duration = .seconds(5),
                loadPage: @escaping @MainActor (HomeTimelineKind, String?) async throws -> [Row],
                loadEntries: @escaping @MainActor ([String], HomeTimelineKind) async throws -> [Row],
                saveSelection: ((HomeTimelineKind) -> Void)? = nil) {
        self.timeline = timeline
        self.live = live
        self.gateInterval = gateInterval
        self.loadPage = loadPage
        self.loadEntries = loadEntries
        self.saveSelection = saveSelection
    }

    /// 直前に見えていた行（先頭からの移動だけを伝えるときに使う）。
    public var visibleEntryIDs: [String] { visibleIDs }

    public enum Action {
        case select(HomeTimelineKind)
        case reload, loadOlder, retry, showNewPosts
    }

    public func send(action: Action) async {
        switch action {
        case .select(let timeline): await select(timeline)
        case .reload: await reload()
        case .loadOlder: await loadOlder()?.value
        case .retry: await retry()
        case .showNewPosts: await showNewPosts()
        }
    }

    public var canRequestOlder: Bool {
        !closed && !refreshing && !loadingOlder && (hasMore || olderError) && !posts.isEmpty
    }

    private var canLoadOlder: Bool {
        active && hasMore && !loading && !loadingOlder && refreshTask == nil && !error && !olderError && !posts.isEmpty
    }

    /// 画面が見えている間だけ呼ぶ（`.task`）。取り消されると、ライブ通知の購読とゲートの予約をやめる。
    public func run() async {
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
    private func requestRefresh(includeHead: Bool) {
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
    public func reload() async {
        await refresh(retain: false, includeHead: true)
    }

    /// エラーの表示から再試行する。先頭が取れていなければ先頭から、表示範囲の確認だけが失敗したならその範囲だけを取り直す。
    public func retry() async {
        await refresh(retain: !error, includeHead: error)
    }

    public func refresh(retain: Bool, includeHead: Bool) async {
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
            var fetched: [Row]?
            if fetchHead { fetched = try await loadPage(selected, nil) }
            guard version == generation, !Task.isCancelled else { return }
            let head = fetched ?? []
            let complete = fetched != nil && head.count < Self.pageSize
            let headIDs = Set(head.map(\.entryID))
            let missing = complete ? [] : checkIDs.filter { !headIDs.contains($0) }
            var checked: [Row] = []
            var checkedSuccessfully = true
            if !missing.isEmpty {
                do { checked = try await loadEntries(missing, selected) } catch {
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
    @discardableResult
    public func loadOlder() -> Task<Void, Never>? {
        guard canRequestOlder, let tail = posts.last else { return nil }
        let version = generation
        let cursor = tail.entryID
        let selected = timeline
        loadingOlder = true
        olderTask = Task { [weak self] in
            guard let self else { return }
            do {
                let page = try await loadPage(selected, cursor)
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
        return olderTask
    }

    /// 行が表示されたとき。末尾 10 件に入ったら次のページを先読みする。
    public func rowAppeared(_ post: Row) {
        guard canLoadOlder, let index = posts.lastIndex(where: { $0.entryID == post.entryID }),
              index >= posts.count - Self.prefetchDistance else { return }
        loadOlder()
    }

    /// 表示中の行が変わったとき。確認していない行が入ったら、表示範囲だけを確かめる。
    /// 新着があるまま先頭へ戻ったら、先頭を取り直す。
    public func viewport(_ ids: [String], atTop top: Bool) {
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
    public func showNewPosts() async {
        newPostCount = 0
        atTop = true
        await refresh(retain: true, includeHead: true)
    }

    public func select(_ value: HomeTimelineKind) async {
        guard !closed else { return }
        guard value != timeline else {
            await reload()
            return
        }
        timeline = value
        saveSelection?(value)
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

    public func shutdown() {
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

/// タイムラインの窓の更新。Web の `mergeTimelineWindow` と同じ規則で、読み込み済みの履歴は取り直さず、
/// 確認した範囲（先頭と `checkedIDs`）にない行だけを消す。
private enum HomeTimelineMerge<Row: HomeTimelineEntry> {
    static func merge(current: [Row], head: [Row], checkedIDs: [String], checked: [Row],
                      atTop: Bool) -> [Row] {
        let headIDs = Set(head.map(\.entryID))
        let lastOverlap = current.lastIndex { headIDs.contains($0.entryID) }
        let replaceHead = atTop || lastOverlap != nil
        let history: ArraySlice<Row> = if replaceHead {
            lastOverlap.map { current[($0 + 1)...] } ?? []
        } else { current[...] }
        let checkedSet = Set(checkedIDs)
        var updates: [String: Row] = [:]
        for entry in head + checked { updates[entry.entryID] = entry }
        var seen: Set<String> = []
        var result: [Row] = []
        for entry in (replaceHead ? head : []) + Array(history) {
            let id = entry.entryID
            if seen.contains(id) || (checkedSet.contains(id) && updates[id] == nil) { continue }
            seen.insert(id)
            result.append(updates[id] ?? entry)
        }
        return result
    }

    /// 前回の先頭と重なるまでの新着の件数。履歴に切れ目があっても、先頭に対して数える。
    static func newCount(head: [Row], previous: [Row]) -> Int {
        let known = Set(previous.map(\.entryID))
        return head.firstIndex { known.contains($0.entryID) } ?? head.count
    }
}
