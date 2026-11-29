import Foundation
import Observation

@Observable @MainActor
final class LinkedMessageState {
    enum Status { case loading, found(Message), missing, failed }
    var status: Status = .loading
}

@MainActor
final class LinkedMessageDemand {
    let stream: AsyncStream<String>
    private let continuation: AsyncStream<String>.Continuation
    private(set) var ids: Set<String> = []
    init() { (stream, continuation) = AsyncStream.makeStream() }
    func add(_ id: String) { if ids.insert(id).inserted { continuation.yield(id) } }
    func remove(_ id: String) { ids.remove(id) }
    func finish() { continuation.finish() }
}

@Observable @MainActor
final class LinkedMessages {
    @Observable @MainActor final class Feed {
        var demand = LinkedMessageDemand()
        var task: Task<Void, Never>?
        var states: [String: LinkedMessageState] = [:]
        var failed = false
        var readers = 0
        var readersByID: [String: Int] = [:]
    }
    private let client: any ChatClient
    private let retryDelay: Duration
    private var feeds: [String: Feed] = [:]
    private(set) var encryptedChannelIDs: Set<String> = []
    private var active = true
    init(client: any ChatClient, retryDelay: Duration = .seconds(1)) { self.client = client; self.retryDelay = retryDelay }

    func state(channelID: String, messageID: String) -> LinkedMessageState? { feeds[channelID]?.states[messageID] }

    func watch(channelID: String, messageID: String) async {
        guard active, !Task.isCancelled else { return }
        let feed = feeds[channelID] ?? Feed()
        feeds[channelID] = feed
        feed.readers += 1
        feed.readersByID[messageID, default: 0] += 1
        defer {
            feed.readers -= 1
            feed.readersByID[messageID, default: 1] -= 1
            if feed.readersByID[messageID] == 0 {
                feed.readersByID[messageID] = nil
                feed.states[messageID] = nil
                feed.demand.remove(messageID)
            }
            if feed.readers == 0 {
                feed.task?.cancel(); feed.demand.finish()
                feeds[channelID] = nil
            }
        }
        if feed.states[messageID] == nil {
            let state = LinkedMessageState()
            if feed.failed { state.status = .failed }
            feed.states[messageID] = state
        }
        feed.demand.add(messageID)
        if feed.task == nil {
            feed.task = Task { [weak self, client, retryDelay] in
                var backoff = retryDelay
                while !Task.isCancelled {
                    do {
                        try await client.observeLinkedMessages(channelID: channelID, demand: feed.demand) { id, row in
                            if row?.ciphertext != nil || row?.epoch != nil { self?.encryptedChannelIDs.insert(channelID) }
                            guard let state = feed.states[id] else { return }
                            if let row, row.channel_id == channelID, row.deleted_at == nil { state.status = .found(row) }
                            else { state.status = .missing }
                        }
                        return
                    } catch {
                        guard !Task.isCancelled else { return }
                        feed.failed = true
                        for state in feed.states.values { state.status = .failed }
                        if case ZooError.rejected(let status, _) = error, [401, 403, 404].contains(status) { return }
                        if case ZooError.expiredSession = error { return }
                        do { try await Task.sleep(for: backoff) } catch { return }
                        backoff = min(backoff * 2, .seconds(30))
                        feed.demand.finish()
                        feed.demand = LinkedMessageDemand()
                        for id in feed.states.keys { feed.demand.add(id) }
                    }
                }
            }
        }

        let idle = AsyncStream<Void> { _ in }
        for await _ in idle { }
    }

    func close() {
        active = false
        for feed in feeds.values { feed.task?.cancel(); feed.demand.finish() }
        feeds = [:]
        encryptedChannelIDs = []
    }
}

/// リンク表示の間だけ、チャンネルごとに1本の差分接続と、ID指定のsubsetを共有する。
@MainActor
final class LinkedMessageSync {
    let api: APIClient
    let sync: SyncSession?
    let channelID: String
    private var state = MessageSyncState()
    private var loaded = Set<String>()
    private var demand: LinkedMessageDemand?
    private var loadingSnapshot = false
    private var buffered: [(Data, HTTPURLResponse)] = []
    private var bufferedBytes = 0

    init(api: APIClient, sync: SyncSession?, channelID: String) {
        self.api = api; self.sync = sync; self.channelID = channelID
    }

    func observe(_ demand: LinkedMessageDemand, receive: @escaping @MainActor (String, Message?) -> Void) async throws {
        self.demand = demand
        let version = sync?.channelVersion(channelID)
        try self.check(version: version)
        let request = try await api.request("api/shapes/messages", query: state.query.merging(["channel_id": channelID]) { _, new in new })
        let (data, response) = try await api.transport.send(request, timeout: .seconds(10))
        try self.check(version: version)
        try state.apply(data, response: response)
        guard state.shape.handle != nil, state.shape.offset != "now" else { throw ZooError.invalidResponse }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { try await self.loadSnapshots(demand, version: version, receive: receive) }
            group.addTask { try await self.observeUpdates(version: version, receive: receive) }
            defer { group.cancelAll() }
            try await group.next()
        }
    }

    private func loadSnapshots(_ demand: LinkedMessageDemand, version: UUID?,
                               receive: @escaping @MainActor (String, Message?) -> Void) async throws {
        for await id in demand.stream {
            try check(version: version)
            guard demand.ids.contains(id) else { continue }
            var query = state.query
            query["live"] = nil; query["cursor"] = nil
            query["channel_id"] = channelID
            query["subset__where"] = "id = $1"
            query["subset__params"] = String(decoding: try JSONEncoder().encode(["1": id]), as: UTF8.self)
            query["subset__order_by"] = "created_at DESC, id DESC"
            query["subset__limit"] = "1"
            let request = try await api.request("api/shapes/messages", query: query)
            loadingSnapshot = true
            let (data, response) = try await api.transport.send(request, timeout: .seconds(10))
            try check(version: version)
            _ = try state.addSnapshot(data, response: response)
            loaded.insert(id)
            // subsetより後の編集・削除を古いスナップショットで上書きしない。
            for (data, response) in buffered { try state.apply(data, response: response) }
            buffered = []; bufferedBytes = 0; loadingSnapshot = false
            guard state.shape.handle != nil, state.shape.offset != "now" else { throw MessageSyncError.reset }
            try publish(receive)
        }
    }

    private func observeUpdates(version: UUID?, receive: @escaping @MainActor (String, Message?) -> Void) async throws {
        var useSSE = true
        while !Task.isCancelled {
            try check(version: version)
            var query = state.query
            query["channel_id"] = channelID
            let result = try await ElectricTransport(api: api).read("api/shapes/messages", query: query, sse: useSSE && state.shape.isLive) { data, response in
                try self.check(version: version)
                if self.loadingSnapshot {
                    self.bufferedBytes += data.count
                    guard self.bufferedBytes <= 4 * 1024 * 1024 else { throw ZooError.invalidResponse }
                    self.buffered.append((data, response))
                    return
                }
                try self.state.apply(data, response: response)
                guard self.state.shape.handle != nil, self.state.shape.offset != "now" else { throw MessageSyncError.reset }
                try self.publish(receive)
            }
            if case .longPolling = result { useSSE = false }
            try await Task.sleep(for: .milliseconds(250))
        }
    }

    private func check(version: UUID?) throws {
        try Task.checkCancellation()
        if let sync, let version { try sync.check(channelID: channelID, channelVersion: version) }
    }

    private func publish(_ receive: @MainActor (String, Message?) -> Void) throws {
        loaded.formIntersection(demand?.ids ?? [])
        state.shape.rows = state.shape.rows.filter { loaded.contains($0.value["id"]?.text ?? "") }
        // 表示中の少数行を同じActor内で復号し、古い結果が新しい更新を追い越さないようにする。
        let rows = try JSONDecoder().decode([Message].self, from: JSONEncoder().encode(Array(state.shape.rows.values)))
        for id in loaded { receive(id, rows.first { $0.id == id }) }
    }
}
