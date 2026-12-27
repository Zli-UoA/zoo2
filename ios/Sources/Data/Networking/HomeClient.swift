import Foundation

/// ホーム（ActivityPub）の取得と操作。Web・Android と同じ `/api/home`・`/api/activitypub` を使う。
@MainActor
protocol HomeClient: Sendable {
    /// 先頭（`before` が `nil`）または `before` より前の 50 件。`author` を渡すと、その投稿者のページ（`timeline=social`）。
    func homeTimeline(_ timeline: HomeTimelineKind, author: String?, before: String?) async throws -> [HomePost]
    /// 表示中の行（最大 100 件）の編集・削除・公開範囲の変更を、1 回の要求で確かめる。
    func homeEntries(_ ids: [String], timeline: HomeTimelineKind, author: String?) async throws -> [HomePost]
    /// 投稿とその返信・返信先（`/api/home/{id}/thread`）。
    func homeThread(_ id: String) async throws -> [HomePost]
    func createHomePost(_ draft: HomeDraft) async throws
    func editHomePost(id: String, content: String) async throws
    func deleteHomePost(id: String) async throws
    func setHomeReaction(postID: String, reaction: String, emojiID: String?, remove: Bool) async throws
    func setHomeRepost(postID: String, remove: Bool) async throws
    /// ActivityPub の配送が使えるか（`/api/activitypub/status`）。
    func homeFederationEnabled() async throws -> Bool
    func setHomeFollow(actor: String, remove: Bool) async throws
    func searchHomeAccounts(_ query: String) async throws -> [HomeAccount]
    func homeAccount(actor: String) async throws -> HomeAccount
}

extension NativeChatClient {
    func homeTimeline(_ timeline: HomeTimelineKind, author: String?, before: String?) async throws -> [HomePost] {
        var query = ["timeline": author == nil ? timeline.rawValue : HomeTimelineKind.social.rawValue]
        if let author { query["author"] = author }
        if let before { query["before"] = before }
        return try JSONDecoder().decode([HomePost].self, from: await api.data("api/home", query: query))
    }

    func homeEntries(_ ids: [String], timeline: HomeTimelineKind, author: String?) async throws -> [HomePost] {
        guard !ids.isEmpty else { return [] }
        // 長いリモート ID を含むので、URL ではなく JSON の本文で送る。
        var body: [String: JSONValue] = [
            "entries": .array(ids.prefix(100).map(JSONValue.string)),
            "timeline": .string(author == nil ? timeline.rawValue : HomeTimelineKind.social.rawValue),
        ]
        if let author { body["author"] = .string(author) }
        let data = try await api.data("api/home/entries", method: "POST", body: body)
        return try JSONDecoder().decode([HomePost].self, from: data)
    }

    func homeThread(_ id: String) async throws -> [HomePost] {
        try JSONDecoder().decode([HomePost].self, from: await homeData([id, "thread"]))
    }

    func createHomePost(_ draft: HomeDraft) async throws {
        var body: [String: JSONValue] = [
            "content": .string(draft.content), "visibility": .string(draft.visibility.rawValue), "apub": .bool(draft.apub),
        ]
        if let reply = draft.inReplyTo { body["in_reply_to"] = .string(reply) }
        _ = try await api.data("api/home", method: "POST", body: body)
    }

    func editHomePost(id: String, content: String) async throws {
        _ = try await homeData([id], method: "PATCH", body: ["content": .string(content)])
    }

    func deleteHomePost(id: String) async throws {
        _ = try await homeData([id], method: "DELETE")
    }

    func setHomeReaction(postID: String, reaction: String, emojiID: String?, remove: Bool) async throws {
        var body: [String: JSONValue] = ["post_id": .string(postID), "reaction": .string(reaction)]
        if let emojiID { body["emoji_id"] = .string(emojiID) }
        _ = try await api.data("api/activitypub/reactions", method: remove ? "DELETE" : "POST", body: body)
    }

    func setHomeRepost(postID: String, remove: Bool) async throws {
        _ = try await api.data("api/activitypub/reposts", method: remove ? "DELETE" : "POST", body: ["post_id": .string(postID)])
    }

    func homeFederationEnabled() async throws -> Bool {
        struct Status: Decodable { let enabled: Bool }
        return try JSONDecoder().decode(Status.self, from: await api.data("api/activitypub/status")).enabled
    }

    func setHomeFollow(actor: String, remove: Bool) async throws {
        _ = try await api.data("api/activitypub/follows", method: remove ? "DELETE" : "POST", body: ["actor": .string(actor)])
    }

    func searchHomeAccounts(_ query: String) async throws -> [HomeAccount] {
        try JSONDecoder().decode([HomeAccount].self, from: await api.data("api/activitypub/search", query: ["q": query]))
    }

    func homeAccount(actor: String) async throws -> HomeAccount {
        try JSONDecoder().decode(HomeAccount.self, from: await api.data("api/activitypub/accounts", query: ["actor": actor]))
    }

    /// `/api/home/{id}...`。連合の投稿の ID は URL なので、`/` を含めて 1 つのパスの区切りとして符号化する。
    private func homeData(_ segments: [String], method: String = "GET", body: [String: JSONValue]? = nil) async throws -> Data {
        var request = try await api.request("api/home", method: method, body: body)
        guard let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw ZooError.invalidConfiguration
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove("/")
        for segment in segments {
            guard !segment.isEmpty, segment != ".", segment != "..", let encoded = segment.addingPercentEncoding(withAllowedCharacters: allowed) else {
                throw ZooError.invalidResponse
            }
            parts.percentEncodedPath += "/" + encoded
        }
        guard let finalURL = parts.url else { throw ZooError.invalidConfiguration }
        request.url = finalURL
        let (data, response) = try await api.transport.send(request)
        try HTTPTransport.check(data, response)
        return data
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
