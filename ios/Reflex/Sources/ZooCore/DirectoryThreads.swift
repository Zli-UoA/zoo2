import Foundation
import Observation

public struct ChannelThreadSummary: Codable, Identifiable, Sendable {
    public let id: String
    public let channel_id: String
    public let content: String
    public let thread_archive_at: String?
    public let reply_count: Int

    public init(id: String, channel_id: String, content: String, thread_archive_at: String?, reply_count: Int) {
        self.id = id
        self.channel_id = channel_id
        self.content = content
        self.thread_archive_at = thread_archive_at
        self.reply_count = reply_count
    }
}

public struct ChannelThreadPage: Codable, Sendable {
    public let items: [ChannelThreadSummary]
    public let next_cursor: String?

    public init(items: [ChannelThreadSummary], next_cursor: String?) {
        self.items = items
        self.next_cursor = next_cursor
    }
}


@Observable @MainActor
public final class ChannelThreads {
    private let client: any DirectoryClient
    public private(set) var byChannel: [String: [ChannelThreadSummary]] = [:]
    public private(set) var loading = false
    public private(set) var error: String?
    private var cursor: String?
    public var hasMore: Bool { cursor != nil }
    @ObservationIgnored public var onExpiredSession: (() -> Void)?
    @ObservationIgnored private var expanded = false
    @ObservationIgnored private var requestID = UUID()
    @ObservationIgnored private var active = true

    public init(client: any DirectoryClient) { self.client = client }

    public enum Action { case refresh, loadMore }

    public func send(action: Action) async {
        switch action {
        case .refresh: await refresh()
        case .loadMore: await loadMore()
        }
    }

    public func run() async {
        while active && !Task.isCancelled {
            await refresh()
            do { try await Task.sleep(for: .seconds(60)) } catch { return }
        }
    }

    public func refresh() async { await fetch(append: false) }
    public func loadMore() async { await fetch(append: true) }

    public func revokeChannel(_ id: String) {
        requestID = UUID()
        byChannel[id] = nil
        loading = false
    }

    public func shutdown() {
        active = false
        requestID = UUID()
        byChannel = [:]
        cursor = nil
        error = nil
        loading = false
    }

    private func fetch(append: Bool) async {
        guard active, !Task.isCancelled, !append || (!loading && cursor != nil) else { return }
        let request = UUID()
        requestID = request
        loading = true
        defer { if requestID == request { loading = false } }
        let rebuild = !append && expanded
        let through = rebuild ? cursor : nil
        do {
            var before = append ? cursor : nil
            var seenCursors = Set<String>()
            var rows: [ChannelThreadSummary] = []
            repeat {
                if let before { seenCursors.insert(before) }
                let page = try await client.joinedThreads(before: before, through: through)
                guard requestID == request, !Task.isCancelled else { return }
                if let next = page.next_cursor, seenCursors.contains(next) { throw ZooError.invalidResponse }
                rows.append(contentsOf: page.items)
                before = page.next_cursor
            } while rebuild && before != nil

            // 更新中に活動順位が変わったスレッドは、追加ページとの境界で重複することがある。
            if append {
                let updates = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                rows = byChannel.values.flatMap { $0 }.map { updates[$0.id] ?? $0 } + rows
            }
            var ids = Set<String>()
            byChannel = Dictionary(grouping: rows.filter { $0.reply_count > 0 && $0.thread_archive_at == nil
                && ids.insert($0.id).inserted }, by: \.channel_id)
            cursor = rebuild ? through : before
            expanded = append || rebuild
            error = nil
        } catch {
            guard requestID == request, !Task.isCancelled else { return }
            self.error = "参加中のスレッドを読み込めませんでした。"
            if case ZooError.expiredSession = error {
                shutdown()
                onExpiredSession?()
            } else if case ZooError.rejected(let status, _) = error, status == 403 {
                byChannel = [:]
                cursor = nil
                expanded = false
            }
        }
    }
}
