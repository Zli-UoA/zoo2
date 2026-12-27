import Foundation
import Observation

@Observable @MainActor
public final class LinkedState<Row> {
    public enum Status { case loading, found(Row), missing, failed }
    public var status: Status = .loading
}

@MainActor
public final class LinkedMessageDemand {
    public let stream: AsyncStream<String>
    private let continuation: AsyncStream<String>.Continuation
    public private(set) var ids: Set<String> = []
    public var onEncrypted: (@MainActor () -> Void)?
    public func recordEncryption() { onEncrypted?() }
    public init() { (stream, continuation) = AsyncStream.makeStream() }
    public func add(_ id: String) { if ids.insert(id).inserted { continuation.yield(id) } }
    public func remove(_ id: String) { ids.remove(id) }
    public func finish() { continuation.finish() }
}

@Observable @MainActor
public final class LinkedStore<Row: ChatRow> {
    public typealias Observe = @MainActor (String, LinkedMessageDemand, @escaping @MainActor (String, Row?) -> Void) async throws -> Void
    @Observable @MainActor final class Feed {
        var demand = LinkedMessageDemand()
        var task: Task<Void, Never>?
        var states: [String: LinkedState<Row>] = [:]
        var failed = false
        var readers = 0
        var readersByID: [String: Int] = [:]
    }
    private let observe: Observe
    private let encrypted: @MainActor (Row) -> Bool
    private let retryDelay: Duration
    private let maxChannels: Int
    private var runningFeedCount = 0
    private var feeds: [String: Feed] = [:]
    public private(set) var encryptedChannelIDs: Set<String> = []
    private var active = true
    public init(retryDelay: Duration, maxChannels: Int, encrypted: @escaping @MainActor (Row) -> Bool,
                observe: @escaping Observe) {
        self.observe = observe
        self.encrypted = encrypted
        self.retryDelay = retryDelay
        self.maxChannels = max(1, maxChannels)
    }

    public func state(channelID: String, messageID: String) -> LinkedState<Row>? { feeds[channelID]?.states[messageID] }

    public func watch(channelID: String, messageID: String) async {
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
                startPendingFeeds()
            }
        }
        if feed.states[messageID] == nil {
            let state = LinkedState<Row>()
            if feed.failed || (feed.task == nil && runningFeedCount >= maxChannels) { state.status = .failed }
            feed.states[messageID] = state
        }
        feed.demand.add(messageID)
        startPendingFeeds()

        let idle = AsyncStream<Void> { _ in }
        for await _ in idle { }
    }

    private func startPendingFeeds() {
        guard active else { return }
        for (channelID, feed) in feeds where feed.task == nil && feed.readers > 0 {
            guard runningFeedCount < maxChannels else { return }
            start(channelID: channelID, feed: feed)
        }
    }

    private func start(channelID: String, feed: Feed) {
        runningFeedCount += 1
        for state in feed.states.values { state.status = .loading }
        feed.task = Task { [weak self, observe, encrypted, retryDelay] in
            defer {
                if let self { runningFeedCount -= 1; startPendingFeeds() }
            }
            var backoff = retryDelay
            while !Task.isCancelled {
                do {
                    feed.demand.onEncrypted = { [weak self] in self?.encryptedChannelIDs.insert(channelID) }
                    try await observe(channelID, feed.demand) { id, row in
                        guard self?.active == true, !Task.isCancelled else { return }
                        if let row, encrypted(row) { self?.encryptedChannelIDs.insert(channelID) }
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
                    if error is CancellationError { return }
                    do { try await Task.sleep(for: backoff) } catch { return }
                    backoff = min(backoff * 2, .seconds(30))
                    feed.demand.finish()
                    feed.demand = LinkedMessageDemand()
                    for id in feed.states.keys { feed.demand.add(id) }
                }
            }
        }
    }

    public func close() {
        active = false
        for feed in feeds.values { feed.task?.cancel(); feed.demand.finish() }
        feeds = [:]
        encryptedChannelIDs = []
    }
}
