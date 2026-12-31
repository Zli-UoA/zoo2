import Foundation
import Observation

@MainActor
public protocol InboxClient: Sendable {
    var serverURL: String { get }
    func channelNoticeSnapshot() async throws -> [ChannelNotice]
    func observeInbox(receive: @MainActor ([ChannelNotice]?) -> Void) async throws
    func federatedNotices(before: String?) async throws -> FederatedNoticePage
    func federatedNotices(ids: [String]) async throws -> [FederatedNotice]
    func observeHomeUpdates(refresh: @MainActor () async -> Void) async throws
    func acknowledgeNotices(ids: [String]?) async throws
    func noticeContext(id: String) async throws -> InboxContext
    func respondToFollow(actor: String, activity: String, accept: Bool) async throws
}

@MainActor
public protocol InboxHomeUpdates: AnyObject {
    func observe(refresh: @escaping @MainActor () async -> Void) async throws
}

@Observable @MainActor
public final class InboxStore {
    private let client: any InboxClient
    private let userID: String
    public private(set) var entries: [InboxEntry] = []
    public private(set) var unreadCount = 0
    private var unreadByPost: [String: Set<String>] = [:]
    private var unreadByMessage: [String: [String: Set<String>]] = [:]
    private var hasFederationCount = false
    private var hasChannelSnapshot = false
    public var iconBadgeCount: Int? {
        hasChannelSnapshot && hasFederationCount ? unreadCount : nil
    }
    public private(set) var hasMore = false
    public private(set) var loadingMore = false
    private var waitingForChannel = true
    private var waitingForFederation = true
    public var loading: Bool { waitingForChannel || waitingForFederation }
    private var channelError: String?
    private var federationError: String?
    private var actionError: String?
    private var readReconciliationError: String?
    public var error: String? { actionError ?? readReconciliationError ?? channelError ?? federationError }
    @ObservationIgnored public var onExpiredSession: (() -> Void)?
    @ObservationIgnored private var active = true
    @ObservationIgnored private var channelRows: [ChannelNotice] = []
    @ObservationIgnored private var federationRows: [FederatedNotice] = []
    @ObservationIgnored private var federationUnread = 0
    @ObservationIgnored private var countRevision = UUID()
    @ObservationIgnored private var nextCursor: String?
    @ObservationIgnored private var loadedOlder = false
    @ObservationIgnored private var headIDs: Set<String> = []
    @ObservationIgnored private var visibleFederatedIDs: Set<String> = []
    @ObservationIgnored private var visibleRefresh: Task<Void, Never>?
    @ObservationIgnored private var gap: (anchors: Set<String>, resume: String?)?
    @ObservationIgnored private var fetching = false
    @ObservationIgnored private var fetchWaiters: [CheckedContinuation<Void, Never>] = []
    public var pendingRefreshCount: Int { fetchWaiters.count }
    @ObservationIgnored private var refreshRequested = false
    @ObservationIgnored private var readReconciliationRequested = false
    @ObservationIgnored private var moreRequested = false
    @ObservationIgnored private var pendingMore: Task<Void, Never>?
    @ObservationIgnored private var pendingReadIDs: Set<String> = []
    @ObservationIgnored private var reconcilingReadIDs = false
    @ObservationIgnored private var readRevision = 0
    @ObservationIgnored private var readChannelIDs: Set<String> = []
    private typealias ReadRequest = (ids: Set<String>, task: Task<Set<String>, Never>)
    @ObservationIgnored private var pendingReads: [UUID: ReadRequest] = [:]
    public private(set) var markingAll = false
    public private(set) var refreshRevision = UUID()
    @ObservationIgnored private var responding: Set<String> = []
    @ObservationIgnored private var runID = UUID()
    @ObservationIgnored private var channelRevision = 0

    /// 共有する `/api/home/live` の接続（ホームのタイムラインと 1 本を使う）。`nil` なら、この画面だけで接続する。
    private let homeUpdates: (any InboxHomeUpdates)?
    @ObservationIgnored private var federationNotified = false
    /// 「ホームを表示」（ActivityPub の表示）がオフなら、連合の通知を取らず、表示もしない。
    @ObservationIgnored private(set) var federationEnabled = true
    @ObservationIgnored private var federationTask: Task<Void, Never>?
    @ObservationIgnored private var federationFetch: Task<Void, Never>?
    @ObservationIgnored private var running = false

    private let webBaseURL: URL?
    private let isOfflineFailure: (any Error) -> Bool

    public init(client: any InboxClient, userID: String, webBaseURL: URL?,
                isOfflineFailure: @escaping (any Error) -> Bool, homeUpdates: (any InboxHomeUpdates)? = nil) {
        self.homeUpdates = homeUpdates
        self.webBaseURL = webBaseURL
        self.isOfflineFailure = isOfflineFailure
        self.client = client
        self.userID = userID
    }

    public var canLoadMore: Bool { active && federationEnabled && hasMore && !loadingMore }
    public var canMarkAllRead: Bool { active && !markingAll && unreadCount > 0 }

    public enum Action {
        case refresh, loadMore, markAllRead
        case markRead(InboxEntry)
        case respond(InboxEntry, accept: Bool)
    }

    public func send(action: Action) async {
        switch action {
        case .refresh: await refresh()
        case .loadMore: await loadMore()
        case .markAllRead: await markAllRead()
        case .markRead(let entry): await markRead(entry)
        case .respond(let entry, let accept): await respond(entry, accept: accept)
        }
    }

    public func run() async {
        guard active, !Task.isCancelled else { return }
        let id = UUID()
        runID = id
        running = true
        startFederation(id)
        await observeChannel(id)
        // 画面が閉じた（取り消された）ら、連合の通知の購読も止める。
        if runID == id {
            running = false
            federationTask?.cancel()
            federationTask = nil
        }
    }

    private func startFederation(_ id: UUID) {
        federationTask?.cancel()
        federationTask = nil
        guard federationEnabled, running else { return }
        federationTask = Task { [weak self] in await self?.observeFederation(id) }
    }

    /// ActivityPub の表示を切り替える。オフにすると購読と取得を止め、連合の通知を一覧と件数から外す。
    public func setFederationEnabled(_ enabled: Bool) {
        guard enabled != federationEnabled else { return }
        federationEnabled = enabled
        if enabled {
            waitingForFederation = true
            hasFederationCount = false
            startFederation(runID)
        } else {
            federationTask?.cancel()
            federationTask = nil
            federationFetch?.cancel()
            federationFetch = nil
            // 進行中の取得の応答で、消した連合の通知が戻らないようにする（応答は federationEnabled で捨てる）。
            pendingMore?.cancel()
            pendingMore = nil
            moreRequested = false
            refreshRequested = false
            readReconciliationRequested = false
            clearFederation()
            hasFederationCount = true
            waitingForFederation = false
            federationError = nil
        }
        render()
    }

    private func observeChannel(_ id: UUID) async {
        var delay = 1
        while active, runID == id, !Task.isCancelled {
            do {
                try await client.observeInbox { rows in
                    guard self.active, self.runID == id, !Task.isCancelled else { return }
                    delay = 1
                    self.receiveChannel(rows)
                }
            } catch {
                guard active, runID == id, !Task.isCancelled else { return }
                waitingForChannel = false
                if handleExpiry(error) { return }
                if denied(error) { receiveChannel([]) }
                channelError = "チャット通知を取得できません。再接続しています。"
            }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            delay = min(30, delay * 2)
        }
    }

    private func observeFederation(_ id: UUID) async {
        var delay = 2
        while active, runID == id, !Task.isCancelled {
            await refreshFederation()
            do {
                if let homeUpdates {
                    try await homeUpdates.observe { [weak self] in
                        guard let self, self.runID == id, self.active, !Task.isCancelled else { return }
                        self.federationNotified = true
                        await self.refreshFederation()
                    }
                } else {
                    try await client.observeHomeUpdates {
                        guard self.runID == id, self.active, !Task.isCancelled else { return }
                        delay = 2
                        await self.refreshFederation()
                    }
                }
            } catch {
                guard active, runID == id, !Task.isCancelled, !handleExpiry(error) else { return }
            }
            if federationNotified { delay = 2; federationNotified = false }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            delay = min(30, delay * 2)
        }
    }

    public func refresh(clearActionError: Bool = true) async {
        guard active, !Task.isCancelled else { return }
        visibleRefresh?.cancel()
        visibleRefresh = nil
        if clearActionError { actionError = nil }
        async let remote: Void = refreshFederation()
        let revision = channelRevision
        do {
            let rows = try await client.channelNoticeSnapshot()
            if active, !Task.isCancelled, revision == channelRevision { receiveChannel(rows) }
        } catch {
            if active, !Task.isCancelled, revision == channelRevision, !handleExpiry(error) {
                waitingForChannel = false
                if denied(error) { receiveChannel([]) }
                channelError = "チャット通知を取得できませんでした。"
            }
        }
        await remote
        if active, !Task.isCancelled, channelError == nil, federationError == nil { refreshRevision = UUID() }
    }

    private func receiveChannel(_ rows: [ChannelNotice]?) {
        channelRevision += 1
        let visible = rows?.filter { $0.user_id == userID } ?? []
        waitingForChannel = rows == nil
        hasChannelSnapshot = rows != nil
        channelError = nil
        guard visible != channelRows else { return }
        channelRows = visible
        if rows != nil { readChannelIDs.formIntersection(visible.lazy.filter { !$0.is_read }.map(\.id)) }
        render()
    }

    public func revokeChannel(_ id: String) {
        receiveChannel(hasChannelSnapshot ? channelRows.filter { $0.channel_id != id } : nil)
    }

    private func refreshFederation(reconcileReads: Bool = true) async {
        guard active, federationEnabled, !Task.isCancelled else { return }
        readReconciliationRequested = readReconciliationRequested || reconcileReads
        if fetching {
            refreshRequested = true
            await withCheckedContinuation { fetchWaiters.append($0) }
            guard active, !Task.isCancelled else { return }
            if refreshRequested { await refreshFederation(reconcileReads: reconcileReads) }
            return
        }
        fetching = true
        await runFederationFetch { [self] in
            repeat {
                refreshRequested = false
                let revision = readRevision
                do {
                    let page = try await client.federatedNotices(before: nil)
                    let head = Set(page.items.map(\.id))
                    let ids = page.next_cursor == nil ? [] : Array(visibleFederatedIDs.subtracting(head).sorted().prefix(100))
                    var checked: [FederatedNotice] = []
                    var checkError: (any Error)?
                    do { checked = ids.isEmpty ? [] : try await client.federatedNotices(ids: ids) }
                    catch { checkError = error }
                    guard active, federationEnabled, !Task.isCancelled else { break }
                    if revision != readRevision {
                        refreshRequested = true
                        continue
                    }
                    // 履歴照合の失敗時も、先頭行と件数は同じ応答から一緒に更新する。
                    mergeHead(page, head: head, checkedIDs: checkError == nil ? Set(ids) : [], checked: checked)
                    render()
                    if let checkError { throw checkError }
                    federationError = nil
                } catch {
                    guard active, federationEnabled, !Task.isCancelled, !handleExpiry(error) else { break }
                    if denied(error) { clearFederation(); render() }
                    federationError = "連合通知を取得できません。再読み込みしてください。"
                }
                if readReconciliationRequested {
                    readReconciliationRequested = false
                    await reconcilePendingReadIDs()
                }
                waitingForFederation = false
            } while refreshRequested && active && federationEnabled && !Task.isCancelled
        }
        finishFetch()
    }

    /// 連合の通知の取得（先頭・追加のページ）。「ホームを表示」をオフにしたら、手動の更新や
    /// 「さらに通知を表示」から始めたものも含めて取り消す（応答を捨てるだけでなく、要求も止める）。
    private func runFederationFetch(_ body: @escaping @MainActor @Sendable () async -> Void) async {
        let fetch = Task { await body() }
        federationFetch = fetch
        await withTaskCancellationHandler { await fetch.value } onCancel: { fetch.cancel() }
        if federationFetch == fetch { federationFetch = nil }
    }

    private func finishFetch() {
        fetching = false
        let waiters = fetchWaiters
        fetchWaiters = []
        waiters.forEach { $0.resume() }
        scheduleMore()
    }

    private func scheduleMore() {
        if moreRequested, active, federationEnabled, !fetching, nextCursor != nil, pendingMore == nil {
            pendingMore = Task {
                defer { pendingMore = nil; scheduleMore() }
                guard active, federationEnabled, !Task.isCancelled else { return }
                moreRequested = false
                await loadMore()
            }
        }
    }

    public func loadMore() async {
        guard canLoadMore, !Task.isCancelled, let cursor = nextCursor else { return }
        guard !fetching else { moreRequested = true; return }
        fetching = true
        loadingMore = true
        await runFederationFetch { [self] in
            do {
                let revision = readRevision
                let result = try await olderPage(after: cursor)
                if active, federationEnabled, !Task.isCancelled {
                    if readRevision == revision {
                        let page = result.page
                        if result.restarted {
                            loadedOlder = false
                            gap = nil
                            mergeHead(page, head: Set(page.items.map(\.id)), checkedIDs: [], checked: [])
                        } else {
                            loadedOlder = true
                            federationRows = distinct(page.items + federationRows)
                            if let gap, page.items.contains(where: { gap.anchors.contains($0.id) }) {
                                nextCursor = gap.resume
                                self.gap = nil
                            } else {
                                nextCursor = page.next_cursor
                                if nextCursor == nil { gap = nil }
                            }
                        }
                        federationError = nil
                        render()
                    } else {
                        moreRequested = true
                        refreshRequested = true
                    }
                }
            } catch {
                if active, federationEnabled, !Task.isCancelled, !handleExpiry(error) {
                    if denied(error) { clearFederation(); render() }
                    federationError = "以前の通知を取得できませんでした。"
                }
            }
        }
        loadingMore = false
        finishFetch()
        if refreshRequested { await refreshFederation() }
    }

    private typealias NoticeOrder = (Date, String)
    private func order(_ row: FederatedNotice) -> NoticeOrder {
        (ZooDate.parse(row.created_at) ?? .distantPast, row.id)
    }

    private func olderPage(after cursor: String) async throws -> (page: FederatedNoticePage, restarted: Bool) {
        var before: String? = cursor
        while let id = before {
            guard active, federationEnabled, !Task.isCancelled else { throw CancellationError() }
            let page = try await client.federatedNotices(before: id)
            guard active, federationEnabled, !Task.isCancelled else { throw CancellationError() }
            guard page.items.isEmpty else { return (page, false) }
            // サーバーは削除済みの境界にも空ページを返す。実際の終端かを確認してから履歴を閉じる。
            let boundary = federationRows.first { $0.id == id }.map(order)
            let newer = federationRows.map(order).filter { key in boundary.map { key > $0 } ?? false }.sorted(by: <)
            let candidates = [id] + newer.prefix(99).map { $0.1 }
            let found = Set(try await client.federatedNotices(ids: candidates).map(\.id))
            guard active, federationEnabled, !Task.isCancelled else { throw CancellationError() }
            if found.contains(id) { return (page, false) }
            before = candidates.first { found.contains($0) }
            // 再試行でも代替境界から続けられるよう、削除前に保存する。
            if let before { nextCursor = before }
            let deleted = Set(candidates).subtracting(found)
            if before != nil {
                federationRows.removeAll { deleted.contains($0.id) }
                render()
            }
        }
        return (try await client.federatedNotices(before: nil), true)
    }

    private func mergeHead(_ page: FederatedNoticePage, head: Set<String>, checkedIDs: Set<String>, checked: [FederatedNotice]) {
        let retainedIDs = Set(federationRows.map(\.id))
        let oldCursor = nextCursor.flatMap { id in federationRows.first { $0.id == id } }
        let oldResume = gap?.resume.flatMap { id in federationRows.first { $0.id == id } }
        if page.next_cursor == nil || retainedIDs.isEmpty {
            federationRows = page.items
            nextCursor = page.next_cursor
            gap = nil
            loadedOlder = false
        } else {
            // 先頭が丸ごと入れ替わった場合だけ、以前読み込んだ範囲の手前まで次ページで補う。
            if !loadedOlder {
                nextCursor = page.next_cursor
            } else if head.isDisjoint(with: retainedIDs) {
                if gap == nil { gap = (anchors: retainedIDs, resume: nextCursor) }
                nextCursor = page.next_cursor
            }
            let checkedRows = Dictionary(checked.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let boundary = page.items.last.map { (ZooDate.parse($0.created_at) ?? .distantPast, $0.id) }
            let older = federationRows.compactMap { row -> FederatedNotice? in
                guard !head.contains(row.id) else { return nil }
                // 最新ページ内から消えた行と、再認可で許可されなかった古い行を削除する。
                if let boundary, (ZooDate.parse(row.created_at) ?? .distantPast, row.id) >= boundary { return nil }
                return checkedIDs.contains(row.id) ? checkedRows[row.id] : row
            }
            federationRows = page.items + older
            // 境界行が削除された場合は、その位置より新しく手前にある履歴から続きを取得する。
            func repaired(_ cursor: String?, previous: FederatedNotice?) -> String? {
                guard let previous, cursor == previous.id, !federationRows.contains(where: { $0.id == cursor }) else { return cursor }
                let boundary = order(previous)
                return federationRows.map(order).filter { $0 > boundary }.min(by: <)?.1 ?? page.next_cursor
            }
            nextCursor = repaired(nextCursor, previous: oldCursor)
            if let current = gap { gap = (current.anchors, repaired(current.resume, previous: oldResume ?? oldCursor)) }
        }
        headIDs = head
        federationUnread = page.unread_count
        hasFederationCount = true
        countRevision = UUID()
        readRevision += 1
    }

    public func setVisible(_ entry: InboxEntry, visible: Bool) {
        guard active, federationEnabled, entry.channelID == nil else { return }
        if !visible {
            visibleFederatedIDs.remove(entry.noticeID)
            return
        }
        guard visibleFederatedIDs.insert(entry.noticeID).inserted, !headIDs.contains(entry.noticeID) else { return }
        visibleRefresh?.cancel()
        visibleRefresh = Task {
            // スクロール中の連続する表示通知をまとめて、現在見えている行だけを問い合わせる。
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard !visibleFederatedIDs.subtracting(headIDs).isEmpty else { return }
            await refreshFederation()
        }
    }

    private func distinct(_ rows: [FederatedNotice]) -> [FederatedNotice] {
        var ids = Set<String>()
        return rows.filter { ids.insert($0.id).inserted }
    }

    private func render() {
        let feed = InboxFeed(channels: channelRows, federated: federationRows, federatedUnread: federationUnread,
                             more: nextCursor != nil, acknowledged: readChannelIDs, server: client.serverURL)
        entries = feed.entries
        unreadCount = feed.unreadCount
        unreadByMessage = feed.unreadByMessage
        unreadByPost = feed.unreadByPost
        hasMore = nextCursor != nil
    }

    public func unreadNoticeIDs(visiblePosts: Set<String>) -> Set<String> {
        guard !markingAll else { return [] }
        return visiblePosts.reduce(into: Set<String>()) { ids, post in
            if let unread = unreadByPost[post] { ids.formUnion(unread) }
        }
    }

    public func unreadNoticeIDs(channelID: String, visibleMessages: Set<String>) -> Set<String> {
        guard !markingAll, let messages = unreadByMessage[channelID] else { return [] }
        return visibleMessages.reduce(into: Set<String>()) { ids, message in
            if let unread = messages[message] { ids.formUnion(unread) }
        }
    }

    public func open(_ entry: InboxEntry, via route: @MainActor (String, String?) async -> Bool) async -> Bool {
        guard active, let channelID = entry.channelID,
              entries.contains(where: { $0.id == entry.id && $0.noticeID == entry.noticeID }) else { return false }
        return await route(channelID, entry.kind == "missed_call" ? nil : entry.messageID)
    }

    public func markRead(_ entry: InboxEntry) async {
        guard active, !markingAll, let current = entries.first(where: { $0.id == entry.id }) else { return }
        // 表示された時点の集合だけを対象にし、画面外で同じ投稿に追加された反応を巻き込まない。
        _ = await saveRead(ids: Set(entry.unreadIDs).intersection(current.unreadIDs))
    }

    public func markViewedNotices(_ ids: Set<String>, visibleIDs: () -> Set<String>) async {
        var remaining = ids
        for delay in [Duration.milliseconds(400), .seconds(1), .seconds(2), .seconds(4)] {
            do { try await Task.sleep(for: delay) } catch { return }
            remaining.formIntersection(visibleIDs())
            guard !Task.isCancelled, active, !remaining.isEmpty else { return }
            remaining = await saveRead(ids: remaining)
            if remaining.isEmpty { return }
        }
    }

    private func saveRead(ids requested: Set<String>) async -> Set<String> {
        guard active, !markingAll, !requested.isEmpty else { return [] }
        var remaining = requested
        var writes: [ReadRequest] = []
        // 通知一覧と会話が同じ通知を既読にするときは、先に始まった保存の結果を共有する。
        for pending in pendingReads.values {
            let shared = remaining.intersection(pending.ids)
            if !shared.isEmpty {
                writes.append((shared, pending.task))
                remaining.subtract(shared)
            }
        }
        if !remaining.isEmpty {
            let ids = remaining
            let key = UUID()
            let task = Task {
                defer { self.pendingReads[key] = nil }
                return await self.writeRead(ids)
            }
            pendingReads[key] = (ids, task)
            writes.append((ids, task))
        }
        var retry: Set<String> = []
        for write in writes {
            let failed = await write.task.value
            retry.formUnion(write.ids.intersection(failed))
        }
        return retry
    }

    private func writeRead(_ ids: Set<String>) async -> Set<String> {
        var remaining = ids
        do {
            let selected = Array(ids)
            for start in stride(from: 0, to: selected.count, by: 500) {
                let batch = Array(selected[start..<min(start + 500, selected.count)])
                let countRevision = countRevision
                try await client.acknowledgeNotices(ids: batch)
                guard active else { return [] }
                remaining.subtract(batch)
                let needsCountRefresh = countRevision != self.countRevision
                applyRead(Set(batch), decrementCount: !needsCountRefresh)
                if needsCountRefresh { await refreshFederation() }
            }
            actionError = nil
        } catch {
            guard active, !handleExpiry(error) else { return [] }
            actionError = "通知を既読にできませんでした。"
            if case ZooError.rejected(let status, _) = error, status == 408 || status == 429 || (500...599).contains(status) {
                return remaining
            }
            if isOfflineFailure(error) { return remaining }
        }
        return []
    }

    public func markAllRead() async {
        guard canMarkAllRead else { return }
        markingAll = true
        defer { markingAll = false }
        let ids = Set(channelRows.map(\.id) + federationRows.map(\.id))
        let countRevision = countRevision
        do {
            try await client.acknowledgeNotices(ids: nil)
            guard active else { return }
            applyRead(ids, decrementCount: countRevision == self.countRevision)
            pendingReadIDs.formUnion(Set(federationRows.map(\.id)).subtracting(ids))
            actionError = nil
            await reconcilePendingReadIDs()
            // 履歴照合の失敗は保持し、全既読後の件数は先頭ページから更新する。
            await refreshFederation(reconcileReads: false)
        } catch {
            if active, !handleExpiry(error) { actionError = "すべての通知を既読にできませんでした。" }
        }
    }

    private func reconcilePendingReadIDs() async {
        guard active, federationEnabled, !Task.isCancelled else { return }
        guard !reconcilingReadIDs else { readReconciliationRequested = true; return }
        reconcilingReadIDs = true
        defer { reconcilingReadIDs = false }
        repeat {
            readReconciliationRequested = false
            while !pendingReadIDs.isEmpty, active, federationEnabled, !Task.isCancelled {
                let batch = Set(pendingReadIDs.sorted().prefix(100))
                let revision = readRevision
                do {
                    let checked = try await client.federatedNotices(ids: batch.sorted())
                    guard active, federationEnabled, !Task.isCancelled else { return }
                    guard revision == readRevision else { continue }
                    let fresh = Dictionary(checked.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                    federationRows = federationRows.compactMap { row in batch.contains(row.id) ? fresh[row.id] : row }
                    pendingReadIDs.subtract(batch)
                    readRevision += 1
                    render()
                } catch {
                    if active, federationEnabled, !Task.isCancelled, !handleExpiry(error) {
                        readReconciliationError = "全既読は完了しましたが、以前の通知の表示を更新できませんでした。再読み込みしてください。"
                    }
                    break
                }
            }
        } while readReconciliationRequested && active && federationEnabled && !Task.isCancelled
        if pendingReadIDs.isEmpty { readReconciliationError = nil }
    }

    private func applyRead(_ ids: Set<String>, decrementCount: Bool = true) {
        readRevision += 1
        readChannelIDs.formUnion(channelRows.lazy.filter { !$0.is_read && ids.contains($0.id) }.map(\.id))
        for i in federationRows.indices where ids.contains(federationRows[i].id) && !federationRows[i].is_read {
            federationRows[i].is_read = true
            if decrementCount { federationUnread = max(0, federationUnread - 1) }
        }
        render()
    }

    public func context(for entry: InboxEntry) async throws -> InboxContext? {
        guard active, entry.channelID != nil, let current = entries.first(where: { $0.id == entry.id }) else { return nil }
        if let joined = current.joinedContext { return joined }
        do {
            let context = try await client.noticeContext(id: current.noticeID)
            guard active, entries.contains(where: { $0.id == current.id && $0.noticeID == current.noticeID }) else { return nil }
            return context
        } catch {
            if !active || handleExpiry(error) || denied(error) { return nil }
            throw error
        }
    }

    public func respond(_ entry: InboxEntry, accept: Bool) async {
        guard active, let row = federationRows.first(where: { $0.id == entry.noticeID }),
              row.pending, row.kind == "follow_request", responding.insert(row.id).inserted else { return }
        defer { responding.remove(row.id) }
        do {
            try await client.respondToFollow(actor: row.actor_id, activity: row.activity_id, accept: accept)
            guard active else { return }
            readRevision += 1
            if let i = federationRows.firstIndex(where: { $0.id == row.id }) { federationRows[i].pending = false }
            actionError = nil
            render()
            await refreshFederation()
        } catch {
            if active, !handleExpiry(error) { actionError = "フォローリクエストに応答できませんでした。" }
        }
    }

    public func actorURL(for entry: InboxEntry) -> URL? {
        guard entry.channelID == nil, let actor = entry.actorIDs.first else { return nil }
        return webRoute("users", id: actor.hasPrefix("local:") ? String(actor.dropFirst(6)) : actor)
    }

    public func webURL(for entry: InboxEntry) -> URL? {
        guard entry.channelID == nil else { return nil }
        return entry.messageID.flatMap { webRoute("posts", id: $0) } ?? actorURL(for: entry)
    }

    private func webRoute(_ section: String, id: String) -> URL? {
        guard !id.isEmpty, id != ".", id != "..", let base = webBaseURL,
              var parts = URLComponents(url: base.appendingPathComponent("home/\(section)"), resolvingAgainstBaseURL: false),
              let encoded = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) else { return nil }
        parts.percentEncodedPath += "/" + encoded
        return parts.url
    }

    private func handleExpiry(_ error: Error) -> Bool {
        guard case ZooError.expiredSession = error else { return false }
        onExpiredSession?()
        return true
    }

    private func denied(_ error: Error) -> Bool {
        guard case ZooError.rejected(let status, _) = error else { return false }
        return status == 403 || status == 404
    }

    private func clearFederation() {
        pendingReadIDs = []
        readReconciliationError = nil
        federationRows = []
        federationUnread = 0
        hasFederationCount = active
        nextCursor = nil
        loadedOlder = false
        headIDs = []
        gap = nil
        visibleFederatedIDs = []
        visibleRefresh?.cancel()
        visibleRefresh = nil
    }

    public func shutdown() {
        active = false
        running = false
        federationTask?.cancel()
        federationTask = nil
        pendingMore?.cancel()
        pendingMore = nil
        moreRequested = false
        finishFetch()
        runID = UUID()
        channelRows = []
        clearFederation()
        readChannelIDs = []
        render()
    }
}
