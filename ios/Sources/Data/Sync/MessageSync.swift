import Foundation

struct MessageFeedRequest: Equatable, Sendable {
    var parentID: String? = nil
    var limit = 50
    var focusID: String? = nil
    /// 暗号化チャンネル。復号した本文は保存しない。暗号文の行もオフラインの記録に残さない（#685）。
    var encrypted = false
    var memory: MessageFeedMemory? = nil
    /// 購読を保ったまま、取得する窓（親投稿ごと）と指定の投稿を変える。ないときは上の値から作る。
    var demand: MessageFeedDemand? = nil
    var key: String { parentID ?? "root" }
}

/// 取得したい窓と、取得しておきたい投稿。ページ送り・スレッドの開閉では購読を張り直さず、この需要だけを変える。
@MainActor final class MessageFeedDemand: Equatable {
    struct Window: Equatable { var parentID: String?; var limit: Int }
    private(set) var windows: [String: Window] = [:]
    private(set) var focusIDs: Set<String> = []
    /// 表示中のスレッド（親投稿）。nil は本流。
    private(set) var activeParentID: String?
    private(set) var revision = 0
    /// 現在のフォーカス先（取り直しの対象はこれと表示中の親だけ）。
    private var currentFocusID: String?
    struct HistoryTarget: Equatable { var id: String; var createdAt: String }
    /// 最新の窓とは別に保持する、50 件より古い位置（最初の未読）の前後。nil は最新の窓だけ。
    private(set) var historyTarget: HistoryTarget?
    private(set) var historyGeneration = 0
    private(set) var historyOlderRequests = 0
    private(set) var historyNewerRequests = 0

    /// 変更の通知は購読ごとに作り直す（終了済みのストリームを次の購読へ持ち越さない）。窓の件数と指定は保持する。
    private var continuation: AsyncStream<Void>.Continuation?
    /// 現在の通知の列の持ち主。終了する購読は、自分が作った列だけを閉じる。
    private(set) var subscriptionID = UUID()

    nonisolated static func == (lhs: MessageFeedDemand, rhs: MessageFeedDemand) -> Bool { lhs === rhs }

    init(limit: Int = 50, parentID: String? = nil, focusID: String? = nil) {
        activeParentID = parentID
        currentFocusID = focusID
        windows[parentID ?? "root"] = Window(parentID: parentID, limit: limit)
        if parentID != nil { windows["root"] = Window(parentID: nil, limit: limit) }
        if let focusID { focusIDs.insert(focusID) }
        if let parentID { focusIDs.insert(parentID) }
    }

    convenience init(_ request: MessageFeedRequest) {
        self.init(limit: request.limit, parentID: request.parentID, focusID: request.focusID)
    }

    var activeKey: String { activeParentID ?? "root" }

    /// 購読を始めるたびに新しい通知の列を作る。前の列は終了させる。
    func subscribe() -> AsyncStream<Void> {
        continuation?.finish()
        let (stream, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        self.continuation = continuation
        subscriptionID = UUID()
        return stream
    }

    /// 窓の件数を増やす（減らさない）。
    func want(parentID: String?, limit: Int) {
        let key = parentID ?? "root"
        if let current = windows[key], current.limit >= limit { return }
        windows[key] = Window(parentID: parentID, limit: limit)
        changed()
    }

    func activate(parentID: String?, limit: Int, focusID: String?) {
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
    func openHistory(id: String, createdAt: String) {
        historyGeneration += 1
        historyTarget = HistoryTarget(id: id, createdAt: createdAt)
        historyOlderRequests = 0; historyNewerRequests = 0
        changed()
    }

    func closeHistory() {
        guard historyTarget != nil else { return }
        historyTarget = nil
        changed()
    }

    /// 履歴の端へ 1 ページ進める（過去側・最新側）。
    func requestHistoryPage(older: Bool) {
        guard historyTarget != nil else { return }
        if older { historyOlderRequests += 1 } else { historyNewerRequests += 1 }
        changed()
    }

    /// 同期の取り直し後は、本流と表示中のスレッドの窓だけを取り直す。
    func prune() {
        windows = windows.filter { $0.key == "root" || $0.key == activeKey }
        focusIDs = Set([currentFocusID, activeParentID].compactMap { $0 })
    }

    /// 読み取りの開始直前に、届いていた需要を取りこぼさないよう起こす。
    func nudge() { continuation?.yield() }
    private func changed() { revision += 1; continuation?.yield() }
    /// 自分の購読（`subscribe` の直後の `subscriptionID`）の列だけを閉じる。後から始まった購読の列は閉じない。
    func finish(_ id: UUID) {
        guard id == subscriptionID else { return }
        continuation?.finish(); continuation = nil
    }
}

/// 表示中の暗号化履歴だけを保持し、追加取得で既読のページを取り直さない。
@MainActor final class MessageFeedMemory: Equatable {
    private var channelID: String?
    private var version: UUID?
    private var state: MessageSyncState?
    private var reader = UUID()

    nonisolated static func == (lhs: MessageFeedMemory, rhs: MessageFeedMemory) -> Bool { lhs === rhs }

    func begin(channelID: String, version: UUID) -> (UUID, MessageSyncState?) {
        if self.channelID != channelID || self.version != version { reset() }
        self.channelID = channelID
        self.version = version
        reader = UUID()
        return (reader, state)
    }

    func store(_ state: MessageSyncState, reader: UUID) throws {
        guard self.reader == reader else { throw CancellationError() }
        self.state = state
    }

    func reset() {
        state = nil
        channelID = nil
        version = nil
        reader = UUID()
    }
}

struct MessageFeedSnapshot: Sendable {
    let messages: [Message]?
    var fromCache = false
    /// false: オフセットから取り直した直後の最初の窓。まだ live に追いついておらず、既読化はしない。
    var settled = true
    /// 保存まで成功した。保存に失敗した間は false（先読みはこの間止めない）。
    var persisted = true
    var hasMore = false
    var loadedLimit = 0
    /// 親投稿ごとの窓の状態（本流は "root"）。
    var windows: [String: MessageWindow] = [:]
    /// 最新の窓と離れた履歴を表示している間だけ入る。このとき `messages` は履歴の範囲だけ。
    var history: MessageHistoryInfo?
    /// 取得を終えた履歴の要求の番号（`MessageFeedDemand.historyGeneration`）。取得できなかった場合も進む。
    var historyGeneration = 0
}

struct MessageHistoryInfo: Sendable, Equatable {
    var hasOlder: Bool
    var hasNewer: Bool
    var olderDone: Int
    var newerDone: Int
}

/// 最新の窓と離れて保持する履歴の範囲（両端を含む）。端の先に続きがあるかを持つ。
struct MessageHistory: Sendable, Equatable {
    var oldestDate: String
    var oldestID: String
    var newestDate: String
    var newestID: String
    var hasOlder = true
    var hasNewer = true
}

struct MessageWindow: Codable, Sendable, Equatable {
    var parentID: String?
    var limit = 0
    var hasMore = true
    var oldestDate: String?
    var oldestID: String?
}

struct SnapshotBoundary: Codable, Sendable, Equatable {
    let xmin: String
    let xmax: String
    let xip_list: [String]
    let database_lsn: String
    var keys: Set<String> = []

    enum CodingKeys: String, CodingKey { case xmin, xmax, xip_list, database_lsn, keys }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        xmin = try values.decode(String.self, forKey: .xmin)
        xmax = try values.decode(String.self, forKey: .xmax)
        xip_list = try values.decode([String].self, forKey: .xip_list)
        database_lsn = try values.decode(String.self, forKey: .database_lsn)
        keys = try values.decodeIfPresent(Set<String>.self, forKey: .keys) ?? []
    }

    func contains(_ txids: [UInt64]) throws -> Bool {
        guard let min = UInt64(xmin), let max = UInt64(xmax) else { throw ZooError.invalidResponse }
        let active = try Set(xip_list.map { value -> UInt64 in
            guard let id = UInt64(value) else { throw ZooError.invalidResponse }
            return id
        })
        // Electricの32bit xidを、スナップショットのxmaxに最も近いepochへ戻す。
        let latest = txids.map { max &+ UInt64(bitPattern: Int64(Int32(bitPattern: UInt32(truncatingIfNeeded: $0 &- max)))) }.max()
        guard let latest else { return false }
        return latest < min || (latest < max && !active.contains(latest))
    }
}

struct MessageSyncState: Codable, Sendable, Equatable {
    var shape = ShapeState(offset: "now")
    var windows: [String: MessageWindow] = [:]
    var boundaries: [SnapshotBoundary] = []
    /// 最後に確認できた行は表示に使い、失効した同期位置は再開に使わない。
    var needsRefetch: Bool?
    /// 最新の窓と離れた履歴。保存せず、取り直しの後は需要から取得し直す。
    var history: MessageHistory?
    /// 取得を終えた履歴の要求の番号とページ数。行と同じ状態に持ち、表示する行と一緒に通知する（保存しない）。
    var historyGeneration = 0
    var historyOlderDone = 0
    var historyNewerDone = 0

    private enum CodingKeys: String, CodingKey { case shape, windows, boundaries, needsRefetch }

    private static func isBefore(_ date: String, _ id: String, _ otherDate: String, _ otherID: String) -> Bool {
        date < otherDate || (date == otherDate && id < otherID)
    }

    private func isRoot(_ row: [String: JSONValue]) -> Bool { row["parent_id"]?.text == nil }

    /// 表示する行。履歴が最新と離れている間は、履歴の範囲より新しい本流の行を含めない。
    var displayRows: [String: [String: JSONValue]] { visibleRows(keeping: nil) }

    /// `parentID` は表示中のスレッドの親。履歴の範囲より新しくても、移動先のスレッドは親と返信を表示する。
    func visibleRows(keeping parentID: String?) -> [String: [String: JSONValue]] {
        guard let history else { return shape.rows }
        let roots = shape.rows.filter { _, row in
            guard isRoot(row), let date = row["created_at"]?.text, let id = row["id"]?.text else { return false }
            return id == parentID || !Self.isBefore(history.newestDate, history.newestID, date, id)
        }
        let rootIDs = Set(roots.values.compactMap { $0["id"]?.text })
        // 表示しない親（最新の窓の投稿）への返信は、履歴の本流に混ぜない。
        return shape.rows.filter { key, row in
            if isRoot(row) { return roots[key] != nil }
            return row["parent_id"]?.text.map(rootIDs.contains) ?? false
        }
    }

    /// 履歴の行を手放す（最新の窓より古い本流の行を消す）。
    mutating func dropHistory() {
        guard history != nil else { return }
        history = nil
        guard let date = windows["root"]?.oldestDate, let id = windows["root"]?.oldestID else { return }
        for (key, row) in shape.rows where isRoot(row) {
            if let rowDate = row["created_at"]?.text, let rowID = row["id"]?.text, Self.isBefore(rowDate, rowID, date, id) {
                shape.removeRow(key)
            }
        }
    }

    /// 保存する状態。離れた履歴の行は、最新の窓の続きではないので含めない。
    var persistable: MessageSyncState {
        var copy = self
        copy.dropHistory()
        copy.historyGeneration = 0; copy.historyOlderDone = 0; copy.historyNewerDone = 0
        return copy
    }

    /// 履歴の最新側が最新の窓に届いたら、1 つの窓へ連結する（以降は通常のページ送り）。
    mutating func joinHistoryIfContiguous() {
        guard let history else { return }
        var window = windows["root"] ?? MessageWindow(parentID: nil)
        if history.hasNewer, let date = window.oldestDate, let id = window.oldestID,
           Self.isBefore(history.newestDate, history.newestID, date, id) { return }
        window.oldestDate = history.oldestDate
        window.oldestID = history.oldestID
        window.hasMore = history.hasOlder
        let held = shape.rows.values.filter { isRoot($0) }.count
        window.limit = max(window.limit, (held + 49) / 50 * 50)
        windows["root"] = window
        self.history = nil
    }

    var query: [String: String] {
        shape.query.merging(["log": "changes_only"]) { _, value in value }
    }

    /// リンク先の購読は、暗号化の判定に行の全列が要るため `replica=full` のまま読む。
    var fullReplicaQuery: [String: String] { query.merging(["replica": "full"]) { _, value in value } }

    mutating func apply(_ data: Data, response: HTTPURLResponse, onEncrypted: (() -> Void)? = nil) throws {
        if response.statusCode == 409 { try apply(events: [], response: response, onEncrypted: onEncrypted); return }
        try HTTPTransport.check(data, response)
        try apply(events: data.isEmpty ? [] : JSONDecoder().decode([ShapeEvent].self, from: data), response: response, onEncrypted: onEncrypted)
    }

    /// 応答を一度だけ復号した行の列を直接受け取る（SSE の 1 回分を JSON へ戻して読み直さない）。状態コードは確認済みとする。
    mutating func apply(events: [ShapeEvent], response: HTTPURLResponse, onEncrypted: (() -> Void)? = nil) throws {
        if response.statusCode == 409 {
            self = MessageSyncState()
            shape.reset(handle: response.value(forHTTPHeaderField: "electric-handle"))
            shape.offset = "now"
            return
        }
        shape.isLive = false
        if events.contains(where: { $0.headers.control == "must-refetch" }) {
            self = MessageSyncState()
            return
        }
        shape.handle = response.value(forHTTPHeaderField: "electric-handle") ?? shape.handle
        shape.offset = response.value(forHTTPHeaderField: "electric-offset") ?? shape.offset
        shape.cursor = response.value(forHTTPHeaderField: "electric-cursor") ?? shape.cursor
        guard shape.handle != nil, shape.offset != "now" else { throw ZooError.invalidResponse }
        for event in events {
            if Self.encryptedRow(event.value) { onEncrypted?() }
            try shape.applyMove(event.headers)
            if let lsn = event.headers.lsn.flatMap(UInt64.init) {
                boundaries.removeAll { (UInt64($0.database_lsn) ?? .max) <= lsn }
            }
            if let operation = event.headers.operation {
                guard let key = event.key else { throw ZooError.invalidResponse }
                let duplicate = try boundaries.contains {
                    guard $0.keys.contains(key) else { return false }
                    return try $0.contains(event.headers.txids ?? [])
                }
                if duplicate { continue }
                switch operation {
                case "delete": shape.removeRow(key)
                case "insert", "update":
                    guard let value = event.value else { throw ZooError.invalidResponse }
                    let row = (shape.rows[key] ?? [:]).merging(value) { _, value in value }
                    // replica=defaultの更新は変更列だけを持つ。保持している行にだけ重ね、窓の外の行は増やさない。
                    if shape.rows[key] != nil || includes(row) {
                        shape.rows[key] = row
                        shape.recordTags(event.headers, key: key)
                    }
                default: throw ZooError.invalidResponse
                }
            }
            if event.headers.control == "up-to-date" {
                shape.isLive = true
                if let lsn = event.headers.global_last_seen_lsn.flatMap(UInt64.init) {
                    boundaries.removeAll { (UInt64($0.database_lsn) ?? .max) <= lsn }
                }
            }
        }
        if response.statusCode == 204 || response.value(forHTTPHeaderField: "electric-up-to-date") != nil { shape.isLive = true }
    }

    private static func encryptedRow(_ row: [String: JSONValue]?) -> Bool {
        ["ciphertext", "epoch"].contains { key in row?[key].map { $0 != .null } ?? false }
    }

    private func includes(_ row: [String: JSONValue]) -> Bool {
        let parent = row["parent_id"]?.text
        guard let window = windows[parent ?? "root"] else { return false }
        guard let date = row["created_at"]?.text, let id = row["id"]?.text else { return false }
        guard let oldest = window.oldestDate else { return !window.hasMore }
        return date > oldest || (date == oldest && id >= (window.oldestID ?? ""))
    }

    mutating func addSnapshot(_ data: Data, response: HTTPURLResponse, onEncrypted: (() -> Void)? = nil) throws -> [[String: JSONValue]] {
        struct Subset: Decodable { let data: [ShapeEvent]; var metadata: SnapshotBoundary }
        try HTTPTransport.check(data, response)
        guard response.value(forHTTPHeaderField: "electric-handle") == shape.handle else { throw MessageSyncError.reset }
        var subset = try JSONDecoder().decode(Subset.self, from: data)
        guard UInt64(subset.metadata.database_lsn) != nil, UInt64(subset.metadata.xmin) != nil,
              UInt64(subset.metadata.xmax) != nil else { throw ZooError.invalidResponse }
        var values: [[String: JSONValue]] = []
        for event in subset.data {
            guard let key = event.key, let value = event.value, event.headers.operation == "insert" else { throw ZooError.invalidResponse }
            if Self.encryptedRow(value) { onEncrypted?() }
            shape.rows[key] = value
            shape.recordTags(event.headers, key: key)
            subset.metadata.keys.insert(key)
            values.append(value)
        }
        boundaries.append(subset.metadata)
        return values
    }
}

enum MessageSyncError: Error { case reset }

extension JSONValue {
    var text: String? { if case .string(let value) = self { value } else { nil } }
}

/// 行ごとに復号結果を覚え、変わった行だけを復号する（表示のたびに全行を JSON へ戻して読み直さない）。
@MainActor final class MessageRowCache {
    private var entries: [String: (row: [String: JSONValue], message: Message)] = [:]

    func decode(_ rows: [String: [String: JSONValue]]) async throws -> [Message] {
        let changed = rows.filter { entries[$0.key]?.row != $0.value }
        if !changed.isEmpty {
            for (key, message) in try await decodeKeyedRows(changed) { entries[key] = (rows[key] ?? [:], message) }
        }
        if entries.count > rows.count { entries = entries.filter { rows[$0.key] != nil } }
        return rows.keys.compactMap { entries[$0]?.message }
    }
}

@concurrent private func decodeKeyedRows(_ rows: [String: [String: JSONValue]]) async throws -> [String: Message] {
    let decoder = JSONDecoder(), encoder = JSONEncoder()
    return try rows.mapValues { try decoder.decode(Message.self, from: encoder.encode($0)) }
}

/// 同期状態を参照型で持つ。取得の往復（await）をまたいで書き込み権を持たず、ライブ更新と窓の取得を交互に進める。
@MainActor final class MessageStateBox {
    var value: MessageSyncState { didSet { revision += 1 } }
    private(set) var revision = 0
    /// 窓の取得中は、届いたライブ更新を貯めて、窓の更新後に適用する。
    var busy = 0
    private var bufferedItems: [(ElectricBatch, HTTPURLResponse)] = []
    private var bufferedHead = 0
    private(set) var bufferedCost = 0
    var hasBuffered: Bool { bufferedHead < bufferedItems.count }
    /// 貯めた更新の大きさ（バイト数の目安）の上限。超えたら貯めず、確定済みの位置から取り直す。
    static let bufferLimit = 16 * 1024 * 1024
    func buffer(_ batch: ElectricBatch, _ response: HTTPURLResponse) -> Bool {
        let cost: Int
        switch batch {
        case .events(let events):
            cost = events.reduce(0) { $0 + 256 + ($1.value?.values.reduce(0) { $0 + Self.approximateSize($1) } ?? 0) }
        case .raw(let data): cost = data.count + 1
        }
        guard bufferedCost + cost <= Self.bufferLimit else { return false }
        bufferedCost += cost
        bufferedItems.append((batch, response))
        return true
    }
    private static func approximateSize(_ value: JSONValue) -> Int {
        switch value {
        case .string(let text): return text.utf8.count + 16
        case .array(let items): return items.reduce(16) { $0 + approximateSize($1) }
        case .object(let fields): return fields.reduce(16) { $0 + $1.key.utf8.count + approximateSize($1.value) }
        default: return 16
        }
    }
    func takeBuffered() -> (ElectricBatch, HTTPURLResponse)? {
        guard hasBuffered else { return nil }
        defer {
            bufferedHead += 1
            if bufferedHead == bufferedItems.count { clearBuffered() }
        }
        return bufferedItems[bufferedHead]
    }
    func clearBuffered() { bufferedItems.removeAll(); bufferedHead = 0; bufferedCost = 0 }
    /// ライブの読み取り中。窓の追加取得はこの間だけ、読み取りと並行して行う。
    var reading = false
    var job: Task<Void, Never>?
    var readTask: Task<ElectricReadResult, Error>?
    var demandFailure: Error?
    var lookedUp: Set<String> = []
    var lookupHandle: String?
    init(_ value: MessageSyncState) { self.value = value; lookupHandle = value.shape.handle }
}

@MainActor
struct MessageSync {
    let api: APIClient
    let sync: SyncSession
    let channelID: String
    /// `replica=default` の同期位置。旧形式（`messages-v1:`、`replica=full`）は読まず、消す。
    var key: String { "messages-v2:" + channelID }
    private var legacyKey: String { "messages-v1:" + channelID }

    func observe(_ request: MessageFeedRequest, receive: @MainActor (MessageFeedSnapshot) -> Void) async throws {
        // 窓の追加取得を並行して進めるため、表示への通知を別のタスクからも呼べるようにする（呼び出しの間だけ有効）。
        try await withoutActuallyEscaping(receive) { receive in try await observeFeed(request, receive: receive) }
    }

    private func observeFeed(_ request: MessageFeedRequest, receive: @escaping @MainActor (MessageFeedSnapshot) -> Void) async throws {
        let version = sync.channelVersion(channelID)
        try sync.check(channelID: channelID, channelVersion: version)
        let memory = request.encrypted ? request.memory : nil
        let (reader, retained) = memory?.begin(channelID: channelID, version: version) ?? (UUID(), nil)
        // 暗号化履歴は表示中のメモリーだけを使い、以前の平文キャッシュは読まない。
        var restored = retained
        if !request.encrypted {
            do { restored = try await sync.load(key, as: MessageSyncState.self) }
            catch {
                try sync.check(channelID: channelID, channelVersion: version)
                if error is CancellationError || error is SyncInvalidation { throw error }
            }
        }
        // 旧形式（replica=full）の記録は同期位置として使わず、行だけを表示用に引き継ぐ（更新直後のオフラインでも履歴を見せる）。
        // 新形式の保存に成功してから消す。
        if !request.encrypted, restored == nil, var legacy = try? await sync.load(legacyKey, as: MessageSyncState.self),
           legacy.shape.isLive, !legacy.shape.rows.isEmpty {
            legacy.needsRefetch = true
            restored = legacy
        }
        let demand = request.demand ?? MessageFeedDemand(request)
        let rowCache = MessageRowCache()
        // 保存済みの窓の件数までは、取り直さずに維持する。
        for (key, window) in demand.windows { demand.want(parentID: window.parentID, limit: restored?.windows[key]?.limit ?? 0) }
        let box = MessageStateBox(restored.flatMap { $0.needsRefetch == true ? nil : $0 } ?? MessageSyncState())
        var savedState = restored
        var retrySaveAfter = ContinuousClock.now
        @MainActor func persist(_ stored: MessageSyncState) async throws {
            let value = stored.persistable
            try sync.check(channelID: channelID, channelVersion: version)
            if request.encrypted {
                try memory?.store(value, reader: reader)
                return
            }
            guard savedState != value, .now >= retrySaveAfter else { return }
            if try await sync.storeRecovery(value, key: key, channelID: channelID, channelVersion: version) {
                savedState = value
                await sync.removeLegacy(legacyKey)
            } else {
                retrySaveAfter = .now + .seconds(1)
            }
        }
        var committedState: MessageSyncState?
        var visibleSnapshot: MessageFeedSnapshot?
        /// 直近に通知した一覧が前提にした、表示中のスレッドの親。履歴の表示中に変わったら、保持した行から作り直す。
        var publishedParentID: String?
        @MainActor func snapshot(_ value: MessageSyncState, messages: [Message]?, fromCache: Bool, settled: Bool, persisted: Bool) -> MessageFeedSnapshot {
            let active = value.windows[demand.activeKey]
            let history = value.history.map {
                MessageHistoryInfo(hasOlder: $0.hasOlder, hasNewer: $0.hasNewer, olderDone: value.historyOlderDone, newerDone: value.historyNewerDone)
            }
            return MessageFeedSnapshot(messages: messages, fromCache: fromCache, settled: settled, persisted: persisted,
                                       hasMore: active?.hasMore ?? true, loadedLimit: active?.limit ?? 0, windows: value.windows,
                                       history: history, historyGeneration: value.historyGeneration)
        }
        // 表示・保存の通知は 1 つずつ行い、待たされた通知は最新の状態を出す（古い状態が新しい状態を上書きしない）。
        var publishing = false
        var publishWaiters: [CheckedContinuation<Void, Never>] = []
        @MainActor func acquirePublish() async {
            if publishing { await withCheckedContinuation { publishWaiters.append($0) } } else { publishing = true }
        }
        @MainActor func releasePublish() {
            if publishWaiters.isEmpty { publishing = false } else { publishWaiters.removeFirst().resume() }
        }
        @MainActor func publish(_ given: MessageSyncState, fromCache: Bool) async throws {
            await acquirePublish()
            defer { releasePublish() }
            let value = fromCache ? given : (box.value.shape.isLive ? box.value : given)
            // 履歴の表示が取り消された・開き直された場合は、その履歴の行を通知しない（最新側の一覧を置き換えない）。
            let historyGeneration = demand.historyGeneration
            let parentID = demand.activeParentID
            let messages = try await rowCache.decode(value.visibleRows(keeping: parentID))
            try sync.check(channelID: channelID, channelVersion: version)
            if !fromCache { try await persist(value) }
            let saved = fromCache || request.encrypted || savedState == value.persistable
            if value.history != nil, demand.historyTarget == nil || historyGeneration != demand.historyGeneration { return }
            let next = snapshot(value, messages: messages, fromCache: fromCache, settled: true, persisted: saved)
            committedState = value
            visibleSnapshot = next
            publishedParentID = parentID
            receive(next)
        }
        // 取り直した直後の窓を、追いつきの往復を待たずに表示する。非 live のため保存はしない。
        @MainActor func publishEarly(_ value: MessageSyncState) async throws {
            let historyGeneration = demand.historyGeneration
            let parentID = demand.activeParentID
            let messages = try await rowCache.decode(value.visibleRows(keeping: parentID))
            try sync.check(channelID: channelID, channelVersion: version)
            // 取り消された・開き直された履歴は通知しない（最新側の一覧を置き換えない）。
            if value.history != nil, demand.historyTarget == nil || historyGeneration != demand.historyGeneration { return }
            let next = snapshot(value, messages: messages, fromCache: false, settled: false, persisted: true)
            visibleSnapshot = next
            publishedParentID = parentID
            receive(next)
        }
        @MainActor func refetch(_ reset: MessageSyncState) async throws {
            demand.prune()
            if !request.encrypted, var committedState, var visible = visibleSnapshot {
                if !visible.fromCache {
                    visible.fromCache = true
                    visibleSnapshot = visible
                    receive(visible)
                }
                for window in visible.windows.values where demand.windows[window.parentID ?? "root"] != nil {
                    demand.want(parentID: window.parentID, limit: window.limit)
                }
                committedState.needsRefetch = true
                try await persist(committedState)
            } else {
                try await persist(reset)
                receive(MessageFeedSnapshot(messages: nil))
            }
        }
        /// ライブの 1 回分を反映して表示する。反映の間に窓の取得が状態を変えたら、最新の状態から計算し直す。
        @MainActor func commitLive(_ batch: ElectricBatch, _ response: HTTPURLResponse, buffering: Bool) async throws {
            while true {
                let revision = box.revision
                let next = try await updateMessageState(box.value, batch: batch, response: response)
                try sync.check(channelID: channelID, channelVersion: version)
                if buffering, box.busy > 0 {
                    // 追加取得が遅くても貯める量に上限を設け、超えたら確定済みの位置から取り直す。
                    guard box.buffer(batch, response) else { throw MessageSyncError.reset }
                    return
                }
                guard revision == box.revision else { continue }
                box.value = next
                if next.shape.isLive {
                    try await publish(next, fromCache: false)
                } else if next.shape.offset == "now" {
                    box.lookedUp.removeAll()
                    // 同期位置が失効したときは、閲覧中の履歴も現在の需要から取り直す（取得済みの番号は状態と一緒に消える）。
                    try await refetch(next)
                }
                return
            }
        }
        /// 需要のある窓と投稿を取得する（取得済みは何もしない）。ライブの読み取りとは並行しない（または更新を貯めた上で行う）。
        @MainActor func fulfill() async throws {
            while true {
                let revision = demand.revision
                for window in demand.windows.values.sorted(by: { $0.parentID == nil && $1.parentID != nil }) {
                    try await loadWindow(window.parentID, limit: window.limit, box: box)
                }
                try await fulfillHistory()
                if box.lookupHandle != box.value.shape.handle {
                    box.lookedUp.removeAll()
                    box.lookupHandle = box.value.shape.handle
                }
                for id in demand.focusIDs.sorted() where !box.lookedUp.contains(id) {
                    try await loadMessage(id, box: box)
                    box.lookedUp.insert(id)
                }
                if revision == demand.revision { return }
            }
        }
        /// 最新の窓とは別の履歴（最初の未読の前後）を、需要に合わせて取得・破棄する。
        @MainActor func fulfillHistory() async throws {
            if let target = demand.historyTarget {
                if box.value.historyGeneration != demand.historyGeneration {
                    box.value.dropHistory()
                    box.value.historyGeneration = demand.historyGeneration
                    box.value.historyOlderDone = 0; box.value.historyNewerDone = 0
                    try await openHistory(target, box: box)
                }
                while box.value.history?.hasOlder == true, box.value.historyOlderDone < demand.historyOlderRequests {
                    box.value.historyOlderDone += 1
                    try await loadHistoryPage(older: true, box: box)
                }
                while box.value.history?.hasNewer == true, box.value.historyNewerDone < demand.historyNewerRequests {
                    box.value.historyNewerDone += 1
                    try await loadHistoryPage(older: false, box: box)
                }
            } else if box.value.historyGeneration != 0 || box.value.history != nil {
                box.value.historyGeneration = 0
                box.value.dropHistory()
            }
        }
        /// 読み取り中に需要が増えたとき、購読を保ったまま追加の窓を取得し、貯めたライブ更新を窓の更新後に反映する。
        @MainActor func serveDemand() async {
            guard box.reading, box.job == nil, box.value.shape.handle != nil, box.value.shape.offset != "now" else { return }
            let job = Task { @MainActor in
                box.busy += 1
                do {
                    let before = box.revision
                    try await fulfill()
                    let fetched = box.revision != before
                    try sync.check(channelID: channelID, channelVersion: version)
                    // 履歴の表示中にスレッドが切り替わったときも、通信せずに保持した行から一覧を作り直す。
                    var needsPublish = fetched || (box.value.history != nil && publishedParentID != demand.activeParentID)
                    // 貯めた更新を順に反映する。反映・表示・保存の待機中に届いた更新も貯まるので、空になるまで繰り返す。
                    // 空の確認と busy の解除の間には待機を挟まない（挟むと届いた更新が失われる）。
                    repeat {
                        while let (batch, response) = box.takeBuffered() {
                            try await commitLive(batch, response, buffering: false)
                            needsPublish = false
                        }
                        // 取得した窓があるときだけ、新しい窓を表示へ反映する（需要が満たされていれば通知しない）。
                        if needsPublish, box.value.shape.isLive { needsPublish = false; try await publish(box.value, fromCache: false) }
                    } while box.hasBuffered
                } catch {
                    if !(error is CancellationError) { box.demandFailure = error; box.readTask?.cancel() }
                    box.clearBuffered()
                }
                box.busy -= 1
                box.job = nil
            }
            box.job = job
            await job.value
        }
        if let restored, restored.shape.isLive {
            try await publish(restored, fromCache: true)
        }
        let changes = demand.subscribe()
        let subscription = demand.subscriptionID
        let demandListener = Task { @MainActor in
            for await _ in changes where !Task.isCancelled { await serveDemand() }
        }
        // 通知（非エスケープの receive）を呼ぶタスクは、ここを抜ける前にすべて終わらせる。
        @MainActor func cleanup() async {
            demandListener.cancel(); demand.finish(subscription)
            box.job?.cancel(); box.readTask?.cancel()
            await demandListener.value
            await box.job?.value
            _ = try? await box.readTask?.value
        }
        box.value.shape.isLive = false
        var sseFailures = 0
        var catchingUp = true
        var publishesEarly = false
        func resetAll() async throws {
            box.value = MessageSyncState()
            catchingUp = true
            box.lookedUp.removeAll()
            publishesEarly = false
            try await refetch(box.value)
            try await Task.sleep(for: .milliseconds(500))
        }
        do {
            while !Task.isCancelled {
                try sync.check(channelID: channelID, channelVersion: version)
                if box.value.shape.handle == nil || box.value.shape.offset == "now" {
                    let request = try await api.request("api/shapes/messages", query: box.value.query.merging(["channel_id": channelID]) { _, new in new })
                    let (data, response) = try await api.transport.send(request)
                    box.value = try await updateMessageState(box.value, data: data, response: response)
                    publishesEarly = true
                    if box.value.shape.handle == nil || box.value.shape.offset == "now" {
                        try await Task.sleep(for: .milliseconds(500))
                        continue
                    }
                }
                do {
                    let before = box.revision
                    try await fulfill()
                    if publishesEarly, box.value.shape.handle != nil {
                        publishesEarly = false
                        try await publishEarly(box.value)
                    } else if box.revision != before, box.value.shape.isLive {
                        // 接続の合間に取得した窓は、次の読み取りを待たずに表示する。
                        try await publish(box.value, fromCache: false)
                    }
                } catch MessageSyncError.reset {
                    try await resetAll()
                    continue
                }
                var query = box.value.query
                query["channel_id"] = channelID
                if catchingUp { query["live"] = nil; query["cursor"] = nil }
                let useSSE = !catchingUp && box.value.shape.isLive && sseFailures < 3
                let started = ContinuousClock.now
                do {
                    let reading = Task { @MainActor in
                        try await ElectricTransport(api: api).readBatches("api/shapes/messages", query: query, sse: useSSE) { batch, response in
                            try await commitLive(batch, response, buffering: true)
                        }
                    }
                    box.readTask = reading
                    box.reading = true
                    // 読み取りの前に届いた需要は fulfill が取得済み。ここから先に届く需要は serveDemand が受ける。
                    demand.nudge()
                    let transportResult: ElectricReadResult
                    do {
                        transportResult = try await withTaskCancellationHandler { try await reading.value } onCancel: { reading.cancel() }
                    } catch {
                        box.reading = false
                        // 閲覧の拒否（403・404）は、追加取得の結果を待たずに優先して伝える（権限の失効を遅らせない）。
                        var denied = false
                        if case ZooError.rejected(let status, _) = error, status == 403 || status == 404 { denied = true }
                        var resetting = false
                        if case MessageSyncError.reset = error { resetting = true }
                        if Task.isCancelled || denied || resetting { box.job?.cancel() }
                        await box.job?.value
                        if !denied, let failure = box.demandFailure { box.demandFailure = nil; throw failure }
                        box.demandFailure = nil
                        throw error
                    }
                    box.reading = false
                    await box.job?.value
                    if let failure = box.demandFailure { box.demandFailure = nil; throw failure }
                    if case .longPolling = transportResult { sseFailures = 3 }
                } catch MessageSyncError.reset {
                    try await resetAll()
                    continue
                } catch where useSSE && isSSETransportFailure(error) && !Task.isCancelled {
                    sseFailures += 1
                    try await Task.sleep(for: .seconds(1))
                    continue
                }
                catchingUp = !box.value.shape.isLive
                if useSSE && sseFailures < 3 { sseFailures = started.duration(to: .now) < .seconds(1) ? sseFailures + 1 : 0 }
                try await Task.sleep(for: .milliseconds(250))
            }
        } catch {
            await cleanup()
            try sync.check(channelID: channelID, channelVersion: version)
            if case ZooError.rejected(let status, _) = error, status == 403 || status == 404 {
                try await sync.revokeChannel(channelID)
            }
            throw error
        }
        await cleanup()
        throw CancellationError()
    }

    private func loadWindow(_ parentID: String?, limit: Int, box: MessageStateBox) async throws {
        let key = parentID ?? "root"
        while true {
            var window = box.value.windows[key] ?? MessageWindow(parentID: parentID)
            guard window.limit < limit && window.hasMore else { return }
            var parameters: [String: String] = [:]
            var predicates = ["deleted_at IS NULL"]
            if let parent = parentID {
                guard MessageLinks.validID(parent) else { throw ZooError.invalidResponse }
                parameters["1"] = parent
                predicates.append("parent_id = $1")
            } else { predicates.append("parent_id IS NULL") }
            if let date = window.oldestDate, let id = window.oldestID {
                let dateIndex = parameters.count + 1
                let idIndex = dateIndex + 1
                parameters[String(dateIndex)] = date
                parameters[String(idIndex)] = id
                predicates.append("(created_at < $\(dateIndex) OR (created_at = $\(dateIndex) AND id < $\(idIndex)))")
            }
            let values = try await subset(where: predicates.joined(separator: " AND "), parameters: parameters, limit: 50, box: box)
            let sorted = values.sorted {
                let left = $0["created_at"]?.text ?? "", right = $1["created_at"]?.text ?? ""
                return left == right ? ($0["id"]?.text ?? "") > ($1["id"]?.text ?? "") : left > right
            }
            if let last = sorted.last {
                window.oldestDate = last["created_at"]?.text
                window.oldestID = last["id"]?.text
                guard window.oldestDate != nil, window.oldestID != nil else { throw ZooError.invalidResponse }
            }
            window.limit += 50
            window.hasMore = values.count == 50
            box.value.windows[key] = window
        }
    }

    private func loadMessage(_ id: String, box: MessageStateBox) async throws {
        guard MessageLinks.validID(id) else { throw ZooError.invalidResponse }
        if box.value.shape.rows.values.contains(where: { $0["id"]?.text == id }) { return }
        let rows = try await subset(where: "id = $1", parameters: ["1": id], limit: 1, box: box)
        if let parent = rows.first?["parent_id"]?.text, parent != id,
           !box.value.shape.rows.values.contains(where: { $0["id"]?.text == parent }) {
            _ = try await subset(where: "id = $1", parameters: ["1": parent], limit: 1, box: box)
        }
    }

    private func openHistory(_ target: MessageFeedDemand.HistoryTarget, box: MessageStateBox) async throws {
        guard MessageLinks.validID(target.id) else { throw ZooError.invalidResponse }
        let base = "parent_id IS NULL AND deleted_at IS NULL AND "
        let parameters = ["1": target.createdAt, "2": target.id]
        let held = Set(box.value.shape.rows.keys)
        let heldBoundaries = box.value.boundaries
        // 対象の前後を 25 件ずつ取る（Android の履歴ジャンプと同じ）。対象は新しい側に含める。
        let older = try await subset(where: base + "(created_at < $1 OR (created_at = $1 AND id < $2))",
                                     parameters: parameters, limit: 25, box: box)
        let newer = try await subset(where: base + "(created_at > $1 OR (created_at = $1 AND id >= $2))",
                                     parameters: parameters, limit: 25, ascending: true, box: box)
        // 対象が見つからない（削除済みなど）ときは履歴にせず、最新の窓だけで続ける。
        guard newer.contains(where: { $0["id"]?.text == target.id }) else {
            // 取得した前後の行は、離れた履歴として扱えないので捨てる（最新の一覧に混ぜない）。
            for key in Set(box.value.shape.rows.keys).subtracting(held) { box.value.shape.removeRow(key) }
            // 取得で加えた同期の境界も捨てる（残すと、同じ行のライブの追加を重複と見なして落とす）。
            box.value.boundaries = box.value.boundaries.filter { heldBoundaries.contains($0) }
            return
        }
        let rows = older + newer
        func key(_ row: [String: JSONValue]) -> (String, String)? {
            guard let date = row["created_at"]?.text, let id = row["id"]?.text else { return nil }
            return (date, id)
        }
        let keys = rows.compactMap(key).sorted { $0.0 == $1.0 ? $0.1 < $1.1 : $0.0 < $1.0 }
        guard let first = keys.first, let last = keys.last else { return }
        box.value.history = MessageHistory(oldestDate: first.0, oldestID: first.1, newestDate: last.0, newestID: last.1,
                                           hasOlder: older.count == 25, hasNewer: newer.count == 25)
        box.value.joinHistoryIfContiguous()
    }

    /// 履歴の端から 50 件を取る。取得中に履歴が閉じられたら捨てる。
    private func loadHistoryPage(older: Bool, box: MessageStateBox) async throws {
        guard let history = box.value.history else { return }
        let date = older ? history.oldestDate : history.newestDate
        let id = older ? history.oldestID : history.newestID
        let comparison = older ? "<" : ">"
        let rows = try await subset(
            where: "parent_id IS NULL AND deleted_at IS NULL AND (created_at \(comparison) $1 OR (created_at = $1 AND id \(comparison) $2))",
            parameters: ["1": date, "2": id], limit: 50, ascending: !older, box: box)
        guard var current = box.value.history, current == history else { return }
        let keys = rows.compactMap { row -> (String, String)? in
            guard let date = row["created_at"]?.text, let id = row["id"]?.text else { return nil }
            return (date, id)
        }.sorted { $0.0 == $1.0 ? $0.1 < $1.1 : $0.0 < $1.0 }
        if older {
            if let first = keys.first { current.oldestDate = first.0; current.oldestID = first.1 }
            current.hasOlder = rows.count == 50
        } else {
            if let last = keys.last { current.newestDate = last.0; current.newestID = last.1 }
            current.hasNewer = rows.count == 50
        }
        box.value.history = current
        box.value.joinHistoryIfContiguous()
    }

    private func subset(where predicate: String, parameters: [String: String], limit: Int, ascending: Bool = false,
                        box: MessageStateBox) async throws -> [[String: JSONValue]] {
        var query = box.value.query
        query["live"] = nil; query["cursor"] = nil
        query["channel_id"] = channelID
        query["subset__where"] = predicate
        query["subset__params"] = String(decoding: try JSONEncoder().encode(parameters), as: UTF8.self)
        query["subset__order_by"] = ascending ? "created_at, id" : "created_at DESC, id DESC"
        query["subset__limit"] = String(limit)
        let request = try await api.request("api/shapes/messages", query: query)
        let (data, response) = try await api.transport.send(request)
        try sync.check(channelID: channelID)
        if response.statusCode == 409 { throw MessageSyncError.reset }
        // 応答を受けた後の同期処理で状態へ反映する（往復の間は状態を借りない）。
        return try box.value.addSnapshot(data, response: response)
    }
}

@concurrent private func updateMessageState(_ original: MessageSyncState, data: Data,
                                           response: HTTPURLResponse) async throws -> MessageSyncState {
    var state = original
    try state.apply(data, response: response)
    return state
}

@concurrent private func updateMessageState(_ original: MessageSyncState, batch: ElectricBatch,
                                           response: HTTPURLResponse) async throws -> MessageSyncState {
    var state = original
    switch batch {
    case .raw(let data): try state.apply(data, response: response)
    case .events(let events): try state.apply(events: events, response: response)
    }
    return state
}
