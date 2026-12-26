import Foundation

struct RemoteAccount: Decodable, Sendable {
    let id: String
    let user_name: String
    let display_name: String
    let summary: String
    let emojis: [HomeEmoji]?
    var avatar: HomeAvatar? = nil
}

/// ホーム（ActivityPub）のタイムラインの取得。Web・Android と同じ `/api/home` を使う。
@MainActor
protocol HomeClient: Sendable {
    func remoteAccount(actor: String) async throws -> RemoteAccount
    /// 先頭（`before` が `nil`）または `before` より前の 50 件。
    func homeTimeline(_ timeline: HomeTimelineKind, before: String?) async throws -> [HomePost]
    /// 表示中の行（最大 100 件）の編集・削除・公開範囲の変更を、1 回の要求で確かめる。
    func homeEntries(_ ids: [String], timeline: HomeTimelineKind) async throws -> [HomePost]
}

extension NativeChatClient {
    func remoteAccount(actor: String) async throws -> RemoteAccount {
        let data = try await api.data("api/activitypub/accounts", query: ["actor": actor])
        return try JSONDecoder().decode(RemoteAccount.self, from: data)
    }

    func homeTimeline(_ timeline: HomeTimelineKind, before: String?) async throws -> [HomePost] {
        var query = ["timeline": timeline.rawValue]
        if let before { query["before"] = before }
        return try JSONDecoder().decode([HomePost].self, from: await api.data("api/home", query: query))
    }

    func homeEntries(_ ids: [String], timeline: HomeTimelineKind) async throws -> [HomePost] {
        guard !ids.isEmpty else { return [] }
        // 長いリモート ID を含むので、URL ではなく JSON の本文で送る。
        let data = try await api.data("api/home/entries", method: "POST", body: [
            "entries": .array(ids.prefix(100).map(JSONValue.string)), "timeline": .string(timeline.rawValue),
        ])
        return try JSONDecoder().decode([HomePost].self, from: data)
    }
}

/// `/api/home/live` の 1 本の接続を、通知（連合）とホームのタイムラインで共有する。
/// 届いた通知は 1 秒ごとにまとめて、購読しているものへ伝える（Web・Android と同じ）。
/// 接続が切れたら、購読しているすべての `observe` がエラーで戻る。再接続の間隔はそれぞれの呼び出し側が決め、
/// 最初に呼び直したものが新しい接続を始め、ほかはそれに合流する。
@MainActor
final class HomeLiveHub {
    typealias Connect = @MainActor (_ refresh: @MainActor () async -> Void) async throws -> Void

    private struct Listener {
        let refresh: @MainActor () async -> Void
        let finished: CheckedContinuation<Void, any Error>
        var running = false
        var pending = false
        /// 実行中の更新。購読をやめたら取り消す。
        var task: Task<Void, Never>?
    }

    private let connect: Connect
    private let interval: Duration
    private var listeners: [UUID: Listener] = [:]
    private var connection: Task<Void, Never>?
    private var connectionID = UUID()
    private var notifyTask: Task<Void, Never>?

    init(interval: Duration = .seconds(1), connect: @escaping Connect) {
        self.interval = interval
        self.connect = connect
    }

    var isConnected: Bool { connection != nil }
    var listenerCount: Int { listeners.count }

    /// 接続が切れるか、呼び出し元が取り消されるまで戻らない。
    func observe(refresh: @escaping @MainActor () async -> Void) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                guard !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                listeners[id] = Listener(refresh: refresh, finished: continuation)
                start()
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.remove(id, error: CancellationError()) }
        }
    }

    func close() {
        let waiting = listeners.values.map(\.finished)
        listeners.values.forEach { $0.task?.cancel() }
        listeners = [:]
        stop()
        waiting.forEach { $0.resume(throwing: CancellationError()) }
    }

    private func start() {
        guard connection == nil else { return }
        let id = UUID()
        connectionID = id
        connection = Task { [weak self, connect] in
            var failure: any Error = URLError(.networkConnectionLost)
            do {
                try await connect { [weak self] in self?.received() }
            } catch { failure = error }
            self?.finish(id, error: failure)
        }
    }

    private func stop() {
        connectionID = UUID()
        connection?.cancel()
        connection = nil
        notifyTask?.cancel()
        notifyTask = nil
    }

    private func received() {
        guard notifyTask == nil else { return }
        notifyTask = Task { [weak self, interval] in
            try? await Task.sleep(for: interval)
            guard let self, !Task.isCancelled else { return }
            notifyTask = nil
            for id in listeners.keys { notify(id) }
        }
    }

    /// 同じ購読の更新は重ねず、実行中に届いた通知は終わったあとに 1 回だけ伝える。
    private func notify(_ id: UUID) {
        guard var listener = listeners[id] else { return }
        guard !listener.running else {
            listener.pending = true
            listeners[id] = listener
            return
        }
        let refresh = listener.refresh
        listener.running = true
        listener.pending = false
        listener.task = Task { [weak self] in
            await refresh()
            guard let self, !Task.isCancelled, var current = listeners[id] else { return }
            current.running = false
            current.task = nil
            listeners[id] = current
            if current.pending { notify(id) }
        }
        listeners[id] = listener
    }

    private func finish(_ id: UUID, error: any Error) {
        guard connectionID == id else { return }
        connection = nil
        notifyTask?.cancel()
        notifyTask = nil
        let waiting = listeners.values.map(\.finished)
        listeners.values.forEach { $0.task?.cancel() }
        listeners = [:]
        waiting.forEach { $0.resume(throwing: error) }
    }

    private func remove(_ id: UUID, error: any Error) {
        guard let listener = listeners.removeValue(forKey: id) else { return }
        listener.task?.cancel()
        if listeners.isEmpty { stop() }
        listener.finished.resume(throwing: error)
    }
}
