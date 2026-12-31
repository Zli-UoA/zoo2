import Foundation
import Observation

@Observable @MainActor
public final class GlobalSearchStore {
    public enum Phase: String, Encodable, Sendable { case idle, loading, loaded, failed }

    public struct State: Encodable, Sendable {
        public fileprivate(set) var text = ""
        public fileprivate(set) var kind: GlobalSearchKind = .all
        public fileprivate(set) var filters: SearchFilters
        public fileprivate(set) var phase: Phase = .idle
        public fileprivate(set) var items: [SearchItem] = []
        public fileprivate(set) var nextCursor: String?
        public fileprivate(set) var searchedUntil: String?
        public fileprivate(set) var loadingOlder = false
        public fileprivate(set) var validationError: String?
        public fileprivate(set) var hasReversedDays = false
        public fileprivate(set) var error: String?

        public var canLoadOlder: Bool { phase == .loaded && !loadingOlder && nextCursor != nil }
        public var canRetry: Bool { phase == .failed }
        public var isSearching: Bool { phase == .loading || loadingOlder }

        fileprivate mutating func clearResults() {
            items = []
            nextCursor = nil
            searchedUntil = nil
            loadingOlder = false
            error = nil
            phase = .idle
        }
    }

    public enum Action {
        case setText(String), submit, selectKind(GlobalSearchKind)
        case setFilters(SearchFilters), selectPeriod(SearchPeriod), resetFilters
        case loadOlder, retry, openResult(rowID: String)
    }

    private enum Message {
        case viewAction(Action)
        case response(UUID, Result<SearchPage, Error>)
        case timeout(UUID)
        case exclude(String, encrypted: Bool)
        case shutdown
    }

    public static let pageLimit = 20
    public static let timeout: Duration = .seconds(20)
    public private(set) var state: State

    private let client: any GlobalSearchClient
    private let requestTimeout: Duration
    private let now: () -> Date
    private let calendar: Calendar
    private let onExpiredSession: () -> Void
    private let open: (SearchDestination) -> Task<Void, Never>?
    @ObservationIgnored private var inflight: Task<Void, Never>?
    @ObservationIgnored private var opening: (channelID: String, task: Task<Void, Never>)?
    @ObservationIgnored private var requestID: UUID?
    @ObservationIgnored private var active = true
    @ObservationIgnored private var requestedText = ""
    @ObservationIgnored private var revokedChannelIDs: Set<String> = []
    @ObservationIgnored private var encryptedChannelIDs: Set<String> = []
    /// 続きのページでも、検索の開始時に決めた期間の境界を送る。
    @ObservationIgnored private var requestFilters = SearchRequestFilters()

    public init(client: any GlobalSearchClient, timeout: Duration = GlobalSearchStore.timeout,
                now: @escaping () -> Date = Date.init, calendar: Calendar = .autoupdatingCurrent,
                onExpiredSession: @escaping () -> Void = {},
                open: @escaping (SearchDestination) -> Task<Void, Never>? = { _ in nil }) {
        self.client = client
        self.requestTimeout = timeout
        self.now = now
        self.calendar = calendar
        self.onExpiredSession = onExpiredSession
        self.open = open
        state = State(filters: SearchFilters(now: now()))
    }

    @discardableResult
    public func send(action: Action) -> Task<Void, Never>? { update(.viewAction(action)) }

    public func revokeChannel(_ id: String) { update(.exclude(id, encrypted: false)) }
    public func excludeEncryptedChannel(_ id: String) { update(.exclude(id, encrypted: true)) }
    public func shutdown() { update(.shutdown) }

    @discardableResult
    private func update(_ message: Message) -> Task<Void, Never>? {
        guard active else { return nil }
        switch message {
        case .viewAction(.setText(let text)):
            state.text = text
        case .viewAction(.submit):
            let validation = GlobalSearchQuery.validate(state.text)
            if case .success(let normalized) = validation {
                if requestedText == normalized, state.phase == .loading { return inflight }
                requestedText = normalized
                state.validationError = nil
                return start(cursor: nil)
            }
            cancelOpening()
            cancelRequest()
            state.clearResults()
            requestedText = ""
            if case .failure(let failure) = validation { state.validationError = failure.message }
            else { state.validationError = nil }
        case .viewAction(.selectKind(let kind)):
            guard state.kind != kind else { return nil }
            state.kind = kind
            if !requestedText.isEmpty { return start(cursor: nil) }
        case .viewAction(.selectPeriod(let period)):
            var filters = state.filters
            filters.period = period
            if period == .custom {
                let today = calendar.startOfDay(for: now())
                filters.customEnd = today
                filters.customAfter = calendar.date(byAdding: .day, value: -6, to: today) ?? today
            }
            return send(action: .setFilters(filters))
        case .viewAction(.resetFilters):
            return send(action: .setFilters(SearchFilters(now: now())))
        case .viewAction(.setFilters(let filters)):
            guard filters != state.filters, filters.selectionError == nil else { return nil }
            state.filters = filters
            state.hasReversedDays = filters.hasReversedDays(calendar: calendar)
            if !requestedText.isEmpty { return start(cursor: nil) }
        case .viewAction(.loadOlder):
            guard state.canLoadOlder, let cursor = state.nextCursor else { return nil }
            return start(cursor: cursor)
        case .viewAction(.retry):
            guard state.canRetry else { return nil }
            return start(cursor: state.nextCursor)
        case .viewAction(.openResult(let id)):
            guard let item = state.items.first(where: { $0.rowID == id }) else { return nil }
            cancelOpening()
            guard let task = open(item.destination) else { return nil }
            opening = (item.channel_id, task)
            return task
        case .exclude(let id, let encrypted):
            // 取得中の応答からも取り除く。暗号化を観測した場合は次の検索でも除外する。
            if opening?.channelID == id { cancelOpening() }
            if encrypted { encryptedChannelIDs.insert(id) }
            else { revokedChannelIDs.insert(id) }
            state.items.removeAll { $0.channel_id == id }
        case .shutdown:
            active = false
            cancelOpening()
            cancelRequest()
            state = State(filters: SearchFilters(now: now()))
            requestedText = ""
            requestFilters = SearchRequestFilters()
            revokedChannelIDs = []
            encryptedChannelIDs = []
        case .timeout(let id):
            guard id == requestID else { return nil }
            cancelRequest()
            fail()
        case .response(let id, let result):
            guard id == requestID else { return nil }
            requestID = nil
            inflight = nil
            state.loadingOlder = false
            switch result {
            case .failure(ZooError.expiredSession):
                shutdown()
                onExpiredSession()
            case .failure:
                fail()
            case .success(let page):
                if let next = page.next_cursor, next == state.nextCursor {
                    fail()
                    return nil
                }
                var seen = Set(state.items.map(\.rowID))
                let additions = page.items.filter {
                    !revokedChannelIDs.contains($0.channel_id) && !encryptedChannelIDs.contains($0.channel_id)
                        && seen.insert($0.rowID).inserted
                }
                state.items += additions
                state.nextCursor = page.next_cursor
                state.searchedUntil = page.searched_until ?? state.searchedUntil
                state.phase = .loaded
            }
        }
        return nil
    }

    private func fail() {
        state.loadingOlder = false
        state.error = "検索できませんでした。"
        state.phase = .failed
    }

    private func cancelOpening() {
        opening?.task.cancel()
        opening = nil
    }

    private func cancelRequest() {
        requestID = nil
        inflight?.cancel()
        inflight = nil
    }

    private func start(cursor: String?) -> Task<Void, Never>? {
        cancelRequest()
        if cursor == nil {
            cancelOpening()
            state.clearResults()
            guard !state.hasReversedDays else { return nil }
            requestFilters = state.filters.resolved(now: now(), calendar: calendar)
            revokedChannelIDs = []
            state.phase = .loading
        } else {
            state.loadingOlder = true
            state.error = nil
            state.phase = .loaded
        }
        let id = UUID()
        requestID = id
        let query = requestedText, kind = state.kind, filters = requestFilters
        inflight = Task { [weak self, client, requestTimeout] in
            guard !Task.isCancelled else { return }
            // キャンセルに応じないクライアントでも、期限を過ぎた時点で操作を再開できるようにする。
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: requestTimeout) } catch { return }
                self?.update(.timeout(id))
            }
            defer { timer.cancel() }
            do {
                let page = try await client.search(q: query, type: kind, cursor: cursor, limit: Self.pageLimit, filters: filters)
                self?.update(.response(id, .success(page)))
            } catch {
                self?.update(.response(id, .failure(error)))
            }
        }
        return inflight
    }
}
