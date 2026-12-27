import Foundation
import Observation

public protocol PreviewTransport: Sendable {
    func fetchPreview(_ request: URLRequest, timeout: Duration) async throws -> (Data, HTTPURLResponse)
}

@MainActor
public protocol PreviewCache: AnyObject {
    var active: Bool { get }
    func storedPreview(_ url: URL) async throws -> CachedLinkPreview?
    func storePreview(_ value: CachedLinkPreview, url: URL) async throws
}

public extension MessageLink {
    static func safeURL(_ raw: String) -> URL? {
        guard raw.utf16.count <= 4096, let url = URL(string: raw),
              ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
              url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }
}

public struct LinkPreviewData: Codable, Sendable {
    public var title: String?
    public var description: String?
    public var thumbnail: String?
    public var icon: String?
    public var sitename: String?
    public init(title: String? = nil, description: String? = nil, thumbnail: String? = nil,
                icon: String? = nil, sitename: String? = nil) {
        self.title = title
        self.description = description
        self.thumbnail = thumbnail
        self.icon = icon
        self.sitename = sitename
    }

    public var hasImage: Bool { thumbnail != nil || icon != nil }
    public var hasContent: Bool { [title, description, thumbnail, icon, sitename].contains { $0?.isEmpty == false } }
}

public struct CachedLinkPreview: Codable, Sendable {
    public let data: LinkPreviewData
    public let checkedAt: Date
    public let mediaEndpoint: URL?

    public init(data: LinkPreviewData, checkedAt: Date, mediaEndpoint: URL?) {
        self.data = data
        self.checkedAt = checkedAt
        self.mediaEndpoint = mediaEndpoint
    }
}

@Observable @MainActor
public final class LinkPreviewState {
    public var data: LinkPreviewData?
    public var mediaEndpoint: URL?
    public var cachedMediaEndpoint: URL?
    @ObservationIgnored public fileprivate(set) var lastAttemptAt: Date?
    @ObservationIgnored var didRestore = false
}

/// 公開の画像プロクシの設定。Summaly の取得を始めずに、画像を出す画面（アプリの部品など）が共有して読む。
@Observable @MainActor
public final class MediaProxyState {
    public enum Status: Equatable {
        /// まだ取れていない（取得中を含む）。
        case unknown
        /// 取得できた設定。プロクシが設定されていなければ nil。
        case ready(URL?)
        /// 取得を諦めた。しばらくは取り直さない。
        case failed
    }

    public fileprivate(set) var status: Status = .unknown
}

@MainActor
public final class LinkPreviewStore {
    /// 画像プロクシの設定。`loadMediaEndpoint()` か、外部プレビューの設定取得で入る。
    public let media = MediaProxyState()
    private var mediaTask: Task<Void, Never>?
    private var mediaFailedAt: Date?
    private var mediaVersion: UUID?
    private var mediaReaders: Set<UUID> = []
    private var mediaRead: Task<(URL?, Bool), Never>?
    private let server: String
    private let transport: any PreviewTransport
    private let sync: (any PreviewCache)?
    private var states: [URL: LinkPreviewState] = [:]
    private var requests: [URL: Task<Void, Never>] = [:]
    private var restorations: [URL: Task<Void, Never>] = [:]
    private var requestVersions: [URL: UUID] = [:]
    private var readers: [URL: Int] = [:]
    private var persistentReaders: [URL: Int] = [:]
    private var endpoints: Task<((URL?, Bool), (URL?, Bool)), Never>?
    private var summalySource: (URL?, Bool) = (nil, false)
    private var mediaSource: (URL?, Bool) = (nil, false)
    private let retryDelay: Duration
    private let now: @MainActor () -> Date
    private var active = true
    private var configurationTask: Task<Void, Never>?
    private var configurationVersion: UUID?
    private var sourceWaiters: [UUID: AsyncStream<Void>.Continuation] = [:]

    public init(server: String, source: any PreviewTransport, cache: (any PreviewCache)? = nil,
                retryDelay: Duration = .seconds(2), now: @escaping @MainActor () -> Date = { .now }) {
        self.retryDelay = retryDelay
        self.now = now
        self.server = server
        self.sync = cache
        self.transport = source
    }

    public func state(for url: URL) -> LinkPreviewState {
        if let state = states[url] { return state }
        if states.count >= 256, let unused = states.keys.first(where: { readers[$0] == nil }) { states[unused] = nil }
        let state = LinkPreviewState()
        states[url] = state
        return state
    }

    /// 画像プロクシの設定だけを取る。Summaly の設定とリンク先のメタデータは取らない。
    /// 同時に呼んでも要求は 1 本で、外部プレビューの設定取得とも進行中の要求を共有する。取れた設定は保持する。
    /// 失敗は 2・4 秒後に最大 3 回取り直して止め、止まったあとは 30 秒以上たってからの呼び出しだけが取り直す。
    /// 呼び出しがすべてキャンセルされたら、再試行も止める。
    public func loadMediaEndpoint() async {
        guard active, !mediaSource.1 else { return }
        let reader = UUID()
        mediaReaders.insert(reader)
        await withTaskCancellationHandler {
            await runMediaLoad()
        } onCancel: {
            Task { @MainActor [weak self] in self?.releaseMediaReader(reader) }
        }
        releaseMediaReader(reader)
    }

    private func releaseMediaReader(_ reader: UUID) {
        guard mediaReaders.remove(reader) != nil, mediaReaders.isEmpty else { return }
        mediaVersion = nil
        mediaTask?.cancel(); mediaTask = nil
        cancelUnusedMediaRead()
    }

    /// 画像だけの表示も外部プレビューの設定取得も残っていなければ、進行中の設定の要求を止める。
    private func cancelUnusedMediaRead() {
        guard readers.isEmpty, mediaReaders.isEmpty else { return }
        mediaRead?.cancel(); mediaRead = nil
    }

    private func runMediaLoad() async {
        guard active, !mediaSource.1 else { return }
        if let mediaTask { await mediaTask.value; return }
        if let failed = mediaFailedAt, now().timeIntervalSince(failed) < 30 { return }
        let version = UUID()
        mediaVersion = version
        let task = Task { [weak self] in
            guard let self else { return }
            defer { if mediaVersion == version { mediaTask = nil; mediaVersion = nil } }
            for attempt in 0..<3 {
                guard active, !Task.isCancelled else { return }
                let result = await readMedia()
                guard active, !Task.isCancelled else { return }
                if result.1 {
                    mediaSource = result
                    mediaFailedAt = nil
                    publishMedia()
                    return
                }
                guard attempt < 2 else { break }
                do { try await Task.sleep(for: retryDelay * (1 << attempt)) } catch { return }
            }
            mediaFailedAt = now()
            media.status = .failed
        }
        mediaTask = task
        await task.value
    }

    /// 画像プロクシの設定の読み取り。進行中の要求は、画像だけの取得と外部プレビューの設定取得で共有する。
    private func readMedia() async -> (URL?, Bool) {
        if mediaSource.1 { return mediaSource }
        if let mediaRead {
            let result = await mediaRead.value
            return settle(result)
        }
        let task = Task { [server, transport, mediaSource] in
            await Self.readEndpoint("media-proxy-endpoint", server: server, transport: transport, cached: mediaSource)
        }
        mediaRead = task
        let result = await task.value
        if mediaRead == task { mediaRead = nil }
        return settle(result)
    }

    /// 取れた設定は、Summaly の応答を待たずに保存して公開する。以後の呼び出しが取り直さない。
    private func settle(_ result: (URL?, Bool)) -> (URL?, Bool) {
        if active, !Task.isCancelled, result.1, !mediaSource.1 {
            mediaSource = result
            publishMedia()
        }
        // 共有要求の失敗が遅れて返っても、先に確定した設定を優先する。
        return mediaSource.1 ? mediaSource : result
    }

    private func publishMedia() {
        guard mediaSource.1 else { return }
        media.status = .ready(mediaSource.0)
        // 表示中のカードにも反映する（復元中に確定しても、`watch()` が設定取得を省くため）。
        for (url, state) in states where readers[url] != nil {
            state.mediaEndpoint = mediaSource.0
            state.cachedMediaEndpoint = nil
        }
    }

    public func watch(_ url: URL, persist: Bool = false, once: Bool = false) async {
        guard active, !Task.isCancelled, MessageLink.safeURL(url.absoluteString) != nil,
              MessageLink.target(url, serverURL: server) == nil else { return }
        let persistent = persist && sync != nil
        readers[url, default: 0] += 1
        if persistent { persistentReaders[url, default: 0] += 1 }
        defer {
            if persistent, let count = persistentReaders[url] { persistentReaders[url] = count > 1 ? count - 1 : nil }
            readers[url, default: 1] -= 1
            if readers[url] == 0 {
                readers[url] = nil
                requestVersions[url] = nil
                requests.removeValue(forKey: url)?.cancel()
            }
            if readers.isEmpty {
                configurationVersion = nil
                configurationTask?.cancel(); configurationTask = nil
                endpoints?.cancel(); endpoints = nil
                for waiter in sourceWaiters.values { waiter.finish() }
                sourceWaiters = [:]
                cancelUnusedMediaRead()
            }
        }
        let state = state(for: url)
        if mediaSource.1 {
            state.mediaEndpoint = mediaSource.0
            state.cachedMediaEndpoint = nil
        }
        if persist, let sync, state.data == nil, !state.didRestore {
            await restore(url, state: state, sync: sync)
        }
        guard active, !Task.isCancelled else { return }
        if !persistent || (state.data?.hasImage == true && !mediaSource.1) { startConfiguration() }
        if requests[url] == nil && needsRefresh(state) {
            let version = UUID()
            requestVersions[url] = version
            requests[url] = Task { [weak self] in
                guard let self else { return }
                defer {
                    if requestVersions[url] == version { requests[url] = nil; requestVersions[url] = nil }
                }
                guard active, !Task.isCancelled else { return }
                startConfiguration()
                let summaly = await waitForSummaly()
                guard active, !Task.isCancelled else { return }
                if let summaly, let target = Self.proxyURL(endpoint: summaly, source: url) {
                    await loadMetadata(target, source: url, state: state)
                }
            }
        }
        if once {
            await requests[url]?.value
            return
        }
        let idle = AsyncStream<Void> { _ in }
        for await _ in idle { }
    }

    private func restore(_ url: URL, state: LinkPreviewState, sync: any PreviewCache) async {
        if let restoration = restorations[url] {
            await restoration.value
            return
        }
        // DMなどで通信を試した時刻は残し、保存済みカードの復元だけを先に行う。
        let restoration = Task { [weak self] in
            let cached: CachedLinkPreview?
            do { cached = try await sync.storedPreview(url) }
            catch { return }
            guard let self, active, sync.active, !Task.isCancelled else { return }
            state.didRestore = true
            guard let cached, state.data == nil else { return }
            state.data = cached.data
            state.lastAttemptAt = state.lastAttemptAt ?? cached.checkedAt
            if !mediaSource.1 { state.cachedMediaEndpoint = cached.mediaEndpoint }
        }
        restorations[url] = restoration
        await restoration.value
        restorations[url] = nil
    }

    private func needsRefresh(_ state: LinkPreviewState) -> Bool {
        guard let previous = state.lastAttemptAt else { return true }
        return !(0..<300).contains(now().timeIntervalSince(previous))
    }

    private func startConfiguration() {
        guard configurationTask == nil, !(summalySource.1 && mediaSource.1) else { return }
        let version = UUID()
        configurationVersion = version
        configurationTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if configurationVersion == version { configurationTask = nil; configurationVersion = nil }
            }
            var backoff = retryDelay
            while active && !Task.isCancelled {
                _ = await sources()
                guard active, !Task.isCancelled else { return }
                if mediaSource.1 {
                    for (url, state) in states where readers[url] != nil {
                        state.mediaEndpoint = mediaSource.0
                        state.cachedMediaEndpoint = nil
                    }
                }
                for waiter in sourceWaiters.values { waiter.yield(()) }
                if summalySource.1 && mediaSource.1 { return }
                do { try await Task.sleep(for: backoff) } catch { return }
                backoff = min(backoff * 2, .seconds(30))
            }
        }
    }

    private func waitForSummaly() async -> URL? {
        if summalySource.1 { return summalySource.0 }
        guard !Task.isCancelled else { return nil }
        let id = UUID()
        let events = AsyncStream<Void>.makeStream()
        sourceWaiters[id] = events.continuation
        defer { sourceWaiters[id] = nil; events.continuation.finish() }
        for await _ in events.stream {
            if summalySource.1 { return summalySource.0 }
        }
        return nil
    }

    private func loadMetadata(_ target: URL, source: URL, state: LinkPreviewState) async {
        for attempt in 0...3 {
            do {
                var request = URLRequest(url: target)
                request.setValue("application/json", forHTTPHeaderField: "Accept")
                let (data, _) = try await transport.fetchPreview(request, timeout: .seconds(10))
                let preview = try JSONDecoder().decode(LinkPreviewData.self, from: data)
                guard active, !Task.isCancelled else { return }
                let checkedAt = now()
                if let sync, sync.active, persistentReaders[source] != nil || !preview.hasContent {
                    let cached = CachedLinkPreview(data: preview, checkedAt: checkedAt, mediaEndpoint: mediaSource.0)
                    try? await sync.storePreview(cached, url: source)
                }
                guard active, !Task.isCancelled else { return }
                state.data = preview
                state.lastAttemptAt = checkedAt
                return
            } catch {
                guard active, !Task.isCancelled else { return }
                guard attempt < 3, Self.isTransient(error) else {
                    state.lastAttemptAt = now()
                    return
                }
                do { try await Task.sleep(for: retryDelay * (1 << attempt)) } catch { return }
            }
        }
    }

    private static func isTransient(_ error: Error) -> Bool {
        if case ZooError.rejected(let status, _) = error { return [408, 422, 429, 502, 503, 504].contains(status) }
        if let error = error as? URLError {
            return ![.cancelled, .badURL, .unsupportedURL, .dataLengthExceedsMaximum].contains(error.code)
        }
        return false
    }

    private func sources() async -> (URL?, URL?) {
        if summalySource.1 && mediaSource.1 { return (summalySource.0, mediaSource.0) }
        if let endpoints {
            let result = await endpoints.value
            return (result.0.0, result.1.0)
        }
        let work = Task { [self] in
            async let summaly = Self.readEndpoint("summaly-endpoint", server: server, transport: transport, cached: summalySource)
            async let media = readMedia()
            let result = await (summaly, media)
            if active && !Task.isCancelled {
                summalySource = result.0
                // 先に確定した成功済みの設定を、古い失敗の結果で上書きしない。
                if result.1.1 && !mediaSource.1 { mediaSource = result.1; publishMedia() }
                endpoints = nil
            }
            return (result.0, mediaSource.1 ? mediaSource : result.1)
        }
        endpoints = work
        let result = await work.value
        return (result.0.0, result.1.0)
    }

    private static func readEndpoint(_ path: String, server: String, transport: any PreviewTransport,
                                     cached: (URL?, Bool)) async -> (URL?, Bool) {
        if cached.1 { return cached }
        guard let base = MessageLink.safeURL(server) else { return (nil, true) }
        do {
            let (data, response) = try await transport.fetchPreview(URLRequest(url: base.appendingPathComponent(path)), timeout: .seconds(5))
            guard response.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("text/plain") == true,
                  let raw = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty, !raw.hasPrefix("//"),
                  let url = URL(string: raw, relativeTo: base)?.absoluteURL, validEndpoint(url) else { return (nil, true) }
            return (url, true)
        } catch { return (nil, false) }
    }

    private static func validEndpoint(_ url: URL) -> Bool {
        MessageLink.safeURL(url.absoluteString) != nil &&
        (url.scheme == "https" || ["localhost", "127.0.0.1"].contains(url.host ?? ""))
    }

    public static func proxyURL(endpoint: URL?, source: URL?) -> URL? {
        guard let endpoint, validEndpoint(endpoint), let source, MessageLink.safeURL(source.absoluteString) != nil,
              var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { return nil }
        var query = (parts.queryItems ?? []).filter { !["url", "preview", "static"].contains($0.name) }
        query.append(URLQueryItem(name: "url", value: source.absoluteString))
        parts.queryItems = query
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url
    }

    public func close() {
        active = false
        requests.values.forEach { $0.cancel() }
        restorations.values.forEach { $0.cancel() }
        restorations.removeAll()
        configurationVersion = nil
        configurationTask?.cancel(); configurationTask = nil
        endpoints?.cancel()
        for waiter in sourceWaiters.values { waiter.finish() }
        sourceWaiters = [:]
        mediaTask?.cancel(); mediaTask = nil; mediaFailedAt = nil; mediaVersion = nil; mediaReaders = []
        mediaRead?.cancel(); mediaRead = nil
        media.status = .unknown
        requests = [:]; requestVersions = [:]; states = [:]; summalySource = (nil, false); mediaSource = (nil, false)
    }
}
