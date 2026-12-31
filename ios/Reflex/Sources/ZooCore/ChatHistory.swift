import Foundation
import Observation

/// 取得したい窓と、取得しておきたい投稿。ページ送り・スレッドの開閉では購読を張り直さず、この需要だけを変える。
@MainActor public final class MessageFeedDemand: Equatable {
    public struct Window: Equatable {
        public var parentID: String?
        public var limit: Int
    }
    public private(set) var windows: [String: Window] = [:]
    public private(set) var focusIDs: Set<String> = []
    /// 表示中のスレッド（親投稿）。nil は本流。
    public private(set) var activeParentID: String?
    public private(set) var revision = 0
    /// 現在のフォーカス先（取り直しの対象はこれと表示中の親だけ）。
    private var currentFocusID: String?
    public struct HistoryTarget: Equatable {
        public var id: String
        public var createdAt: String
    }
    /// 最新の窓とは別に保持する、50 件より古い位置（最初の未読）の前後。nil は最新の窓だけ。
    public private(set) var historyTarget: HistoryTarget?
    public private(set) var historyGeneration = 0
    public private(set) var historyOlderRequests = 0
    public private(set) var historyNewerRequests = 0

    /// 変更の通知は購読ごとに作り直す（終了済みのストリームを次の購読へ持ち越さない）。窓の件数と指定は保持する。
    private var continuation: AsyncStream<Void>.Continuation?
    /// 現在の通知の列の持ち主。終了する購読は、自分が作った列だけを閉じる。
    public private(set) var subscriptionID = UUID()

    public nonisolated static func == (lhs: MessageFeedDemand, rhs: MessageFeedDemand) -> Bool { lhs === rhs }

    public init(limit: Int = 50, parentID: String? = nil, focusID: String? = nil) {
        activeParentID = parentID
        currentFocusID = focusID
        windows[parentID ?? "root"] = Window(parentID: parentID, limit: limit)
        if parentID != nil { windows["root"] = Window(parentID: nil, limit: limit) }
        if let focusID { focusIDs.insert(focusID) }
        if let parentID { focusIDs.insert(parentID) }
    }

    public var activeKey: String { activeParentID ?? "root" }

    /// 購読を始めるたびに新しい通知の列を作る。前の列は終了させる。
    public func subscribe() -> AsyncStream<Void> {
        continuation?.finish()
        let (stream, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.continuation = continuation
        subscriptionID = UUID()
        return stream
    }

    /// 窓の件数を増やす（減らさない）。
    public func want(parentID: String?, limit: Int) {
        let key = parentID ?? "root"
        if let current = windows[key], current.limit >= limit { return }
        windows[key] = Window(parentID: parentID, limit: limit)
        changed()
    }

    public func activate(parentID: String?, limit: Int, focusID: String?) {
        var touched = false
        if activeParentID != parentID { activeParentID = parentID; touched = true }
        let key = parentID ?? "root"
        if (windows[key]?.limit ?? 0) < limit { windows[key] = Window(parentID: parentID, limit: limit); touched = true }
        // 取得済みの投稿は取り直さないため、以前のフォーカス先は残すが、取り直しの対象は prune で絞る。
        currentFocusID = focusID
        var ids = Set([focusID, parentID].compactMap { $0 })
        ids.formUnion(focusIDs)
        if ids != focusIDs { focusIDs = ids; touched = true }
        if touched { changed() }
    }

    /// 指定の投稿の前後を、最新の窓とは別に取得する。取得は読み取り中の購読を張り直さず、需要として行う。
    public func openHistory(id: String, createdAt: String) {
        historyGeneration += 1
        historyTarget = HistoryTarget(id: id, createdAt: createdAt)
        historyOlderRequests = 0; historyNewerRequests = 0
        changed()
    }

    public func closeHistory() {
        guard historyTarget != nil else { return }
        historyTarget = nil
        changed()
    }

    /// 履歴の端へ 1 ページ進める（過去側・最新側）。
    public func requestHistoryPage(older: Bool) {
        guard historyTarget != nil else { return }
        if older { historyOlderRequests += 1 } else { historyNewerRequests += 1 }
        changed()
    }

    /// 同期の取り直し後は、本流と表示中のスレッドの窓だけを取り直す。
    public func prune() {
        windows = windows.filter { $0.key == "root" || $0.key == activeKey }
        focusIDs = Set([currentFocusID, activeParentID].compactMap { $0 })
    }

    /// 読み取りの開始直前に、届いていた需要を取りこぼさないよう起こす。
    public func nudge() { continuation?.yield() }
    private func changed() { revision += 1; continuation?.yield() }
    /// 自分の購読（`subscribe` の直後の `subscriptionID`）の列だけを閉じる。後から始まった購読の列は閉じない。
    public func finish(_ id: UUID) {
        guard id == subscriptionID else { return }
        continuation?.finish(); continuation = nil
    }
}

public struct MessageWindow: Codable, Sendable, Equatable {
    public var parentID: String?
    public var limit = 0
    public var hasMore = true
    public var oldestDate: String?
    public var oldestID: String?

    public init(parentID: String? = nil, limit: Int = 0, hasMore: Bool = true,
                oldestDate: String? = nil, oldestID: String? = nil) {
        self.parentID = parentID
        self.limit = limit
        self.hasMore = hasMore
        self.oldestDate = oldestDate
        self.oldestID = oldestID
    }
}

public struct MessageHistoryInfo: Sendable, Equatable {
    public var hasOlder: Bool
    public var hasNewer: Bool
    public var olderDone: Int
    public var newerDone: Int

    public init(hasOlder: Bool, hasNewer: Bool, olderDone: Int, newerDone: Int) {
        self.hasOlder = hasOlder
        self.hasNewer = hasNewer
        self.olderDone = olderDone
        self.newerDone = newerDone
    }
}

@Observable @MainActor
public final class ChatHistory {
    public private(set) var loadingOlder = false
    public private(set) var historyRevision = 0
    private var pendingHistoryKey: String?
    private var pendingHistoryLimit = 0
    /// 最新の窓と離れた履歴（50 件より古い最初の未読の前後）を表示している間は true。この間は既読にしない。
    public private(set) var viewingHistory = false
    private var historyHasOlder = false
    public private(set) var historyHasNewer = false
    public private(set) var loadingNewer = false
    /// 履歴を開いた（最初の未読の位置を取得し終えた）・閉じた（最新へ戻った）ときに増える。画面は位置決めをやり直す。
    public private(set) var historyOpenEpoch = 0
    public private(set) var historyCloseEpoch = 0
    public private(set) var openingHistory = false
    private var closingHistory = false
    private var historyRequested = 0
    private var historyOlderRequested = 0
    private var historyNewerRequested = 0
    /// 取得する窓と指定の投稿。ページ送り・スレッドの開閉は、購読を張り直さずにこの需要だけを変える。
    @ObservationIgnored public private(set) var feedDemand = MessageFeedDemand()
    private var pageLimits: [String: Int] = [:]
    private var morePages: [String: Bool] = [:]

    public init() {}

    public func receive(windows: [String: MessageWindow], fromCache: Bool, hasMessages: Bool,
                        info: MessageHistoryInfo?, generation: Int) {
        for (key, window) in windows {
            morePages[key] = window.hasMore
            pageLimits[key] = max(pageLimits[key] ?? 50, window.limit)
        }
        if !fromCache, hasMessages, let key = pendingHistoryKey,
           let window = windows[key], window.limit >= pendingHistoryLimit || !window.hasMore {
            historyRevision += 1
            pendingHistoryKey = nil
        }
        if !fromCache, hasMessages { applyHistory(info, generation: generation) }
        if !fromCache, pendingHistoryKey == nil { loadingOlder = false }
    }

    public func selectFeed(parentID: String?, focusedMessageID: String?) {
        if parentID != feedDemand.activeParentID { loadingOlder = false; pendingHistoryKey = nil }
        feedDemand.activate(parentID: parentID, limit: pageLimits[parentID ?? "root"] ?? 50, focusID: focusedMessageID)
    }

    public func hasOlder(parentID: String?) -> Bool {
        if parentID == nil, viewingHistory { return historyHasOlder }
        return morePages[parentID ?? "root"] ?? false
    }

    /// 履歴の表示の状態を、取得した結果から更新する。
    private func applyHistory(_ info: MessageHistoryInfo?, generation: Int) {
        viewingHistory = info != nil
        historyHasOlder = info?.hasOlder ?? false
        historyHasNewer = info?.hasNewer ?? false
        if openingHistory, generation >= historyRequested {
            openingHistory = false
            historyOpenEpoch += 1
        }
        if closingHistory, info == nil, generation == 0 {
            closingHistory = false
            historyCloseEpoch += 1
        }
        if pendingHistoryKey == "history" {
            // 続きの取得を終えた、または履歴が最新の窓へ連結された。
            if let info, info.olderDone < historyOlderRequested, info.hasOlder { return }
            historyRevision += 1
            pendingHistoryKey = nil
            loadingOlder = false
        }
        if loadingNewer, info == nil || info!.newerDone >= historyNewerRequested || !info!.hasNewer { loadingNewer = false }
    }

    public var canOpenHistory: Bool { !viewingHistory && !openingHistory }
    public var canLoadNewer: Bool { viewingHistory && historyHasNewer && !loadingNewer }
    public func canLoadOlder(parentID: String?) -> Bool {
        !loadingOlder && feedDemand.activeParentID == parentID && hasOlder(parentID: parentID)
    }

    /// 50 件より古い最初の未読へ移る。最新の窓とは別に、その前後を取得して表示する。
    public func openHistory(around messageID: String, createdAt: String, allowed: Bool) {
        guard allowed, canOpenHistory else { return }
        feedDemand.openHistory(id: messageID, createdAt: createdAt)
        historyRequested = feedDemand.historyGeneration
        openingHistory = true
    }

    /// 履歴の取得中にユーザーが最新側を操作したとき、保留中の履歴表示を取り消す（最新側の一覧と位置を保つ）。
    public func cancelHistoryOpening() {
        guard openingHistory else { return }
        openingHistory = false
        feedDemand.closeHistory()
    }

    /// 履歴を閉じて最新へ戻る。
    public func closeHistory() {
        guard !canOpenHistory else { return }
        openingHistory = false
        closingHistory = true
        loadingOlder = false; loadingNewer = false; pendingHistoryKey = nil
        feedDemand.closeHistory()
    }

    /// 履歴の新しい側の続きを取得する（最新の窓に届くと連結される）。
    public func loadNewer(allowed: Bool) {
        guard allowed, canLoadNewer else { return }
        loadingNewer = true
        historyNewerRequested = feedDemand.historyNewerRequests + 1
        feedDemand.requestHistoryPage(older: false)
    }

    public func loadOlder(parentID: String?, allowed: Bool) {
        guard allowed, canLoadOlder(parentID: parentID) else { return }
        loadingOlder = true
        if parentID == nil, viewingHistory {
            pendingHistoryKey = "history"
            historyOlderRequested = feedDemand.historyOlderRequests + 1
            feedDemand.requestHistoryPage(older: true)
            return
        }
        let key = parentID ?? "root"
        pendingHistoryKey = key
        pageLimits[key] = (pageLimits[key] ?? 50) + 50
        pendingHistoryLimit = pageLimits[key]!
        // 購読は張り直さず、窓の需要だけを増やす。
        feedDemand.want(parentID: parentID, limit: pageLimits[key]!)
    }

    public func interrupted() { loadingOlder = false }

    public func reset() {
        feedDemand = MessageFeedDemand()
        pageLimits = [:]; morePages = [:]; pendingHistoryKey = nil
        viewingHistory = false; historyHasOlder = false; historyHasNewer = false; loadingNewer = false
        openingHistory = false; closingHistory = false
        loadingOlder = false
    }
}
