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
/// ホームの画面が読む一覧。タイムライン・投稿のスレッド・投稿者のページで、同じ取得の規則を使う（Android の `HomeTimeline` と同じ）。
enum HomeFeed: Hashable, Sendable {
    case timeline
    case thread(String)
    case author(String)

    var isThread: Bool {
        if case .thread = self { return true }
        return false
    }
}

/// 書き込み中の投稿と、書き込みの順番。ワークスペースの全ての一覧（タイムライン・スレッド・投稿者のページ）で共有し、
/// 別の画面から同じ投稿へ重ねて書き込まないようにする。各一覧は、書き込みより後に始めた取得でその投稿を受け取るまで、
/// 古い状態のまま操作させない（`HomeStore.isUnconfirmed`）。
@Observable @MainActor
final class HomePendingPosts {
    private(set) var ids: Set<String> = []
    /// 投稿ごとの、最後に書き込みが通った順番。
    private(set) var writes: [String: Int] = [:]
    /// 書き込みの回数。取得を始めた時点の値と比べ、書き込みより前に始めた取得の応答を確認として扱わない。
    @ObservationIgnored private(set) var serial = 0

    func begin(_ id: String) -> Bool {
        ids.insert(id).inserted
    }

    func end(_ id: String) {
        ids.remove(id)
    }

    func markWritten(_ id: String) {
        serial += 1
        writes[id] = serial
    }

    /// 投稿が消えたとき。
    func forget(_ id: String) {
        writes[id] = nil
    }
}

@Observable @MainActor
final class HomeStore {
    static let pageSize = 50
    static let prefetchDistance = 10
    static let viewportLimit = 100

    private let client: any HomeClient
    private let live: HomeLiveHub?
    /// 先頭へ戻す合図。タイムラインで投稿・返信して読み直したら進める。
    private(set) var scrollToTopRequest = 0
    /// 見えている間のライブ通知。投稿者のページでは、見出しのプロフィールも取り直す。
    @ObservationIgnored var onLiveNotified: (@MainActor () -> Void)?
    private let defaults: UserDefaults?
    private let selectionKey: String
    private let gateInterval: Duration
    let feed: HomeFeed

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
    /// 操作中の投稿（リアクション・リノート・削除）。同時に 1 つだけ送る（Web と同じ）。
    private(set) var pendingPostID: String?
    @ObservationIgnored private let sharedPending: HomePendingPosts

    /// 行（`entryID`）ごとに、この一覧がその行を受け取った取得の開始時点（`HomePendingPosts.serial`）。
    /// 同じ投稿のリノートの行と元の投稿の行は別々に更新されるので、行ごとに確かめる。
    private var receivedAt: [String: Int] = [:]

    /// 書き込みのあと、この一覧のこの行がまだ新しい状態を受け取っていないか。受け取るまで、古い状態のまま操作させない
    /// （別の画面や別の行が受け取っていても、この行の状態は古いままなので止める）。
    func isUnconfirmed(_ row: HomePost) -> Bool {
        guard let written = sharedPending.writes[row.id] else { return false }
        return written > receivedAt[row.entryID] ?? 0
    }

    /// 取得で受け取った（または消えたと分かった）行を記録する。書き込みのある投稿の行だけを覚える。
    private func received(_ rows: some Sequence<HomePost>, startedAt: Int) {
        guard !sharedPending.writes.isEmpty else { return }
        for row in rows where sharedPending.writes[row.id] != nil {
            receivedAt[row.entryID] = max(receivedAt[row.entryID] ?? 0, startedAt)
        }
    }

    /// どこかの画面で、この投稿へ書き込んでいる最中か（書き込みのあとの取り直しを含む）。
    func isBusyWriting(_ postID: String) -> Bool {
        sharedPending.ids.contains(postID)
    }

    /// この投稿の操作を止めるか（この一覧の書き込み中、別の画面での同じ投稿の書き込み中、状態の未確認）。
    func isBusy(_ row: HomePost) -> Bool {
        pendingPostID != nil || sharedPending.ids.contains(row.id) || isUnconfirmed(row)
    }
    /// 操作に失敗した投稿。
    private(set) var actionErrorPostID: String?
    /// スレッド・投稿者のページで、対象が見られなくなった（403・404）。
    private(set) var unavailable = false
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    /// `run()` を一度でも始めたか。始める前（テストや読み込みだけの利用）は、見えていない扱いにしない。
    @ObservationIgnored private var started = false
    /// 閉じたか、見えていた画面が見えなくなった。書き込みのあとの取り直しを送らない。
    private var stopped: Bool { closed || (started && !active) }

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

    /// `initial` は一覧から開いた投稿。スレッドを取るまで、その本文を先に出す。
    init(client: any HomeClient, userID: String, server: String, live: HomeLiveHub? = nil,
         defaults: UserDefaults? = .standard, gateInterval: Duration = .seconds(5),
         feed: HomeFeed = .timeline, initial: HomePost? = nil, sharedPending: HomePendingPosts = HomePendingPosts()) {
        self.client = client
        self.sharedPending = sharedPending
        self.live = live
        self.feed = feed
        // 選んだタイムラインを覚えるのは、ホームの一覧だけ。
        self.defaults = feed == .timeline ? defaults : nil
        self.gateInterval = gateInterval
        let key = "zoo.home.timeline|\(server)|\(userID)"
        selectionKey = key
        timeline = feed == .timeline ? defaults?.string(forKey: key).flatMap(HomeTimelineKind.init(rawValue:)) ?? .home : .social
        if let initial {
            var post = initial
            post.entry_id = nil
            post.reposted_by = nil
            post.tree_depth = nil
            posts = [post]
        }
    }

    private var author: String? {
        if case .author(let actor) = feed { return actor }
        return nil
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
        started = true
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
                    self.onLiveNotified?()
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
        actionErrorPostID = nil
        await refresh(retain: false, includeHead: true)
    }

    /// フォロー・解除のあと。見えなくなっていたら取らない（戻ったときに `run()` が先頭から取り直す）。
    func reloadIfVisible() async {
        guard !stopped else { return }
        await reload()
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
        // 後処理も取得のタスクの中で行い、同じタスクを待つ側（`refreshAfterWrite`）が再開した時点で `refreshTask` を空にしておく。
        let task = Task { [weak self] in
            guard let self else { return }
            await self.fetch(version: version, retain: retain, includeHead: includeHead)
            guard version == self.generation else { return }
            self.loading = false
            self.refreshing = false
            self.refreshTask = nil
            if self.deferredRefresh, self.active { self.requestRefresh(includeHead: false) }
        }
        refreshTask = task
        await task.value
    }

    private func fetch(version: Int, retain: Bool, includeHead: Bool) async {
        let startedAt = sharedPending.serial
        let current = posts
        let checkIDs = retain ? Array(visibleIDs.prefix(Self.viewportLimit)) : []
        let selected = timeline
        let author = self.author
        do {
            if case .thread(let id) = feed {
                let thread = try await client.homeThread(id)
                guard version == generation, !Task.isCancelled else { return }
                if thread != posts { posts = thread }
                hasMore = false
                received(thread, startedAt: startedAt)
                error = false
                unavailable = false
                return
            }
            let fetchHead = includeHead || current.isEmpty
            var fetched: [HomePost]?
            if fetchHead { fetched = try await client.homeTimeline(selected, author: author, before: nil) }
            guard version == generation, !Task.isCancelled else { return }
            let head = fetched ?? []
            let complete = fetched != nil && head.count < Self.pageSize
            let headIDs = Set(head.map(\.entryID))
            let missing = complete ? [] : checkIDs.filter { !headIDs.contains($0) }
            var checked: [HomePost] = []
            var checkedSuccessfully = true
            if !missing.isEmpty {
                do { checked = try await client.homeEntries(missing, timeline: selected, author: author) } catch {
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
                // 手元が空なら（読み直し・捨てた直後）、先頭のページをそのまま使う。
                checked: checked, atTop: complete || current.isEmpty || (fetched != nil && top)
            ) : head
            if rows != posts { posts = rows }
            let currentIDs = Set(current.map(\.entryID))
            // 手元が 1 ページ以内なら、先頭のページで続きの有無を決め直す（Web・Android と同じ。
            // 投稿者のページで、連合先の投稿が後から届いて 50 件に達したときも過去を読めるようにする）。
            if fetched != nil, !retain || complete || current.isEmpty || rows.count <= Self.pageSize
                || (top && !head.contains { currentIDs.contains($0.entryID) }) {
                hasMore = head.count == Self.pageSize
            } else if fetched != nil, case .author = feed, !hasMore, !olderError, rows.count > max(current.count, Self.pageSize) {
                // 投稿者のページで、続きがないと見ていた一覧が 1 ページを超えて増えたら（連合先の投稿が後から届いた）、
                // 末尾から続きを確かめる（Web・Android と同じ。空なら `loadOlder` が続きなしに戻す）。
                hasMore = true
            }
            if complete { olderError = false }
            if fetched != nil {
                error = false
                unavailable = false
                validatedIDs = headIDs
            }
            if checkedSuccessfully { validatedIDs.formUnion(checkIDs) }
            // 応答に含まれた投稿と、確認した範囲で返らなかった（消えた・見られない）投稿は、新しい状態が分かった。
            received(head + checked, startedAt: startedAt)
            if checkedSuccessfully, !missing.isEmpty {
                let missingIDs = Set(missing)
                received(current.filter { missingIDs.contains($0.entryID) }, startedAt: startedAt)
            }
            viewportError = !checkedSuccessfully
        } catch {
            guard version == generation, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            // 見られなくなった投稿・投稿者は、先に出していた本文も消す（Web・Android と同じ）。
            if feed != .timeline, case ZooError.rejected(let status, _) = error, status == 403 || status == 404 {
                posts = []
                unavailable = true
                hasMore = false
                olderError = false
                newPostCount = 0
            }
            self.error = true
        }
    }

    /// 過去の 50 件。末尾に近づいたとき（自動）と「過去の投稿を読む」（再試行）から呼ぶ。
    func loadOlder() {
        guard !closed, refreshTask == nil, olderTask == nil, hasMore || olderError, let tail = posts.last else { return }
        if case .thread = feed { return }
        let version = generation
        let cursor = tail.entryID
        let selected = timeline
        let author = self.author
        loadingOlder = true
        let startedAt = sharedPending.serial
        olderTask = Task { [weak self] in
            guard let self else { return }
            do {
                let page = try await client.homeTimeline(selected, author: author, before: cursor)
                guard version == generation, !Task.isCancelled else { return }
                let known = Set(posts.map(\.entryID))
                let added = page.filter { !known.contains($0.entryID) }
                posts += added
                validatedIDs.formUnion(page.map(\.entryID))
                received(added, startedAt: startedAt)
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
        // スレッドは、確認のゲートで全体を取り直す。
        if case .thread = feed { return }
        let next = Array(ids.prefix(Self.viewportLimit))
        let returnedToTop = top && !atTop
        atTop = top
        let changed = next != visibleIDs
        visibleIDs = next
        if returnedToTop, newPostCount > 0 {
            requestRefresh(includeHead: true)
        } else if changed, next.contains(where: { !validatedIDs.contains($0) }) || hasUnconfirmed(next) {
            // 書き込みのあとの取り直しの途中で表示範囲へ戻った行は、確認済みの範囲にあっても状態が古い。
            // 進行中の取得は始めた時点の表示範囲しか確かめないので、終わったあとにもう一度表示範囲を確かめる。
            requestRefresh(includeHead: false)
        }
    }

    /// 表示範囲に、書き込みのあとの新しい状態をまだ受け取っていない行があるか。
    private func hasUnconfirmed(_ entryIDs: [String]) -> Bool {
        guard !sharedPending.writes.isEmpty else { return false }
        let wanted = Set(entryIDs)
        return posts.contains { wanted.contains($0.entryID) && isUnconfirmed($0) }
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
        actionErrorPostID = nil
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

    // MARK: - 操作

    /// リアクションを付ける・外す。1 人 1 つで、別のものを付けると置き換わる（サーバーの規則）。
    func react(to post: HomePost, reaction: String, emojiID: String?, remove: Bool) async {
        await perform(on: post) { [client] in
            try await client.setHomeReaction(postID: post.id, reaction: reaction, emojiID: emojiID, remove: remove)
        }
    }

    func toggleRepost(_ post: HomePost) async {
        guard post.visibility != "followers" else { return }
        await perform(on: post) { [client] in
            try await client.setHomeRepost(postID: post.id, remove: post.reposted == true)
        }
    }

    /// 投稿を編集する。成功したら先頭から確かめ直す。
    func edit(_ post: HomePost, content: String) async -> Bool {
        // ほかの書き込みと重ねず、古い本文のまま上書きしない（リアクション・削除と同じ）。
        guard pendingPostID == nil, !isUnconfirmed(post), sharedPending.begin(post.id) else { return false }
        pendingPostID = post.id
        defer {
            pendingPostID = nil
            sharedPending.end(post.id)
        }
        do {
            try await client.editHomePost(id: post.id, content: content)
            sharedPending.markWritten(post.id)
            await refreshAfterWrite()
            return true
        } catch {
            if case ZooError.expiredSession = error { onExpiredSession?() }
            return false
        }
    }

    /// 投稿を消す。成功したら、取得中の古い応答で投稿が戻らないよう進行中の取得を止め、関連する表示から外す。
    func delete(_ post: HomePost) async -> Bool {
        // 書き込んだあと状態を確かめられていない投稿は、消す操作も受け付けない。
        guard pendingPostID == nil, !isUnconfirmed(post), sharedPending.begin(post.id) else { return false }
        pendingPostID = post.id
        actionErrorPostID = nil
        defer {
            pendingPostID = nil
            sharedPending.end(post.id)
        }
        do {
            try await client.deleteHomePost(id: post.id)
        } catch {
            if case ZooError.expiredSession = error { onExpiredSession?() }
            actionErrorPostID = post.id
            return false
        }
        removeDeleted(post.id)
        return true
    }

    /// 消した投稿を外す。消す前に送った取得の応答で戻らないよう、進行中の取得を止めてから外し、先頭を確かめ直す。
    private func removeDeleted(_ postID: String) {
        cancelFetches()
        sharedPending.forget(postID)
        posts = posts.filter { $0.id != postID }.map { row in
            var row = row
            if row.parent?.id == postID { row.parent = nil }
            if row.quote?.post?.id == postID { row.quote?.post = nil }
            if row.parent?.quote?.post?.id == postID { row.parent?.quote?.post = nil }
            return row
        }
        lastHead = lastHead.filter { $0.id != postID }
        if case .thread(let id) = feed, id == postID {
            // 開いているスレッドの投稿を消したら、取り直しても見つからないので取らない。
            posts = []
            unavailable = true
        } else {
            requestRefresh(includeHead: true)
        }
    }

    private func cancelFetches() {
        generation += 1
        refreshTask?.cancel()
        refreshTask = nil
        olderTask?.cancel()
        olderTask = nil
        refreshing = false
        loadingOlder = false
    }

    /// フォロー・解除で見られる投稿が変わったとき。読み込んだ履歴と確認済みの範囲を捨て、次に見えたときに先頭から取り直す。
    func discard() {
        generation += 1
        // 捨てる前の予約は、捨てた一覧の再確認なので取りやめる。
        gateTimer?.cancel()
        gateTimer = nil
        gatePending = false
        cancelFetches()
        posts = []
        lastHead = []
        validatedIDs = []
        visibleIDs = []
        hasMore = false
        newPostCount = 0
        olderError = false
        error = false
        viewportError = false
        loading = true
        lastRun = nil
        atTop = true
        unavailable = false
        actionErrorPostID = nil
        receivedAt = [:]
    }

    /// フォロー・解除の世代。ほかの画面で変わったら、この一覧も捨てる（`discard`）。
    @ObservationIgnored var viewRevision = 0
    /// この一覧で消して出した削除の通知の世代（`WorkspaceStore.homePostDeleted`）。
    @ObservationIgnored var ownDeletionSerial: Int?

    /// 見えている一覧は、捨てたあと先頭から取り直す（見えていなければ、戻ったときに `run()` が取る）。
    /// 変更した画面自身は、続けて自分で読み直すので `reloadIfActive: false` を渡す。
    func applyViewRevision(_ revision: Int, reloadIfActive: Bool = true) {
        guard revision != viewRevision else { return }
        viewRevision = revision
        discard()
        if reloadIfActive, active { requestRefresh(includeHead: true) }
    }

    /// 別の画面（スレッド・投稿者のページ）で消した投稿を、この一覧からもすぐ外す（Web・Android と同じ）。
    /// 一覧にまだない投稿でも、取得中の応答に含まれているかもしれないので、進行中の取得は止めて取り直す。
    func removeLocally(postID: String) {
        removeDeleted(postID)
    }

    /// 投稿・返信を送ったあと。先頭から読み直す（Web と同じ）。
    func posted() async {
        guard !stopped else { return }
        if feed == .timeline {
            // 取得中の応答は止めずに待ってから、先頭から読み直す。
            await waitForFetches()
            guard !stopped else { return }
            await refresh(retain: false, includeHead: true)
            scrollToTopRequest += 1
        } else {
            await refreshAfterWrite()
        }
    }

    private func waitForFetches() async {
        var waited: [Task<Void, Never>] = []
        while !closed, let pending = refreshTask ?? olderTask, !waited.contains(pending) {
            waited.append(pending)
            await pending.value
        }
    }

    /// 書き込みのあと。進行中の取得は止めずに終わるのを待ち、ゲートの間隔を待たずに先頭から確かめ直す
    /// （取得中だからと後回しにして、操作の結果の反映を遅らせない）。
    @discardableResult
    func refreshAfterWrite() async -> Bool {
        await waitForFetches()
        // 予約していた確認は、この取り直しに含まれるので取りやめる（直後に同じ取得を重ねない）。
        if !stopped {
            gateTimer?.cancel()
            gateTimer = nil
            gatePending = false
            headRequested = false
            lastRun = .now
        }
        // 待つ間に見えなくなった・閉じたなら取らない（戻ったときに `run()` が先頭から取り直す）。
        guard !stopped else { return false }
        await refresh(retain: true, includeHead: true)
        return !error && !viewportError
    }

    private func perform(on post: HomePost, _ action: @escaping @MainActor () async throws -> Void) async {
        guard pendingPostID == nil, !isUnconfirmed(post), sharedPending.begin(post.id) else { return }
        pendingPostID = post.id
        // 取り直した状態が届くまで、同じ投稿の操作を受け付けない（古い状態のまま同じ向きの操作を重ねない。Web と同じ）。
        // 別の画面の同じ投稿も、ワークスペースで共有する書き込み中の印で止める。
        defer {
            pendingPostID = nil
            sharedPending.end(post.id)
        }
        actionErrorPostID = nil
        do {
            try await action()
            // 各画面は、書き込みより後に始めた取得でこの投稿を受け取るまで、その画面での操作を止める。
            // 取り直しに含まれたら外れ、失敗したら行の「更新」で取り直す（画面外に出た投稿は、次に見えたときの確認で外れる）。
            sharedPending.markWritten(post.id)
            await refreshAfterWrite()
        } catch {
            if case ZooError.expiredSession = error { onExpiredSession?() }
            actionErrorPostID = post.id
        }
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
