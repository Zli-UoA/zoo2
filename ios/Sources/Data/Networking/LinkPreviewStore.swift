import Foundation
import Observation

struct LinkPreviewData: Decodable, Sendable {
    var title: String?
    var description: String?
    var thumbnail: String?
    var icon: String?
    var sitename: String?
}

@Observable @MainActor
final class LinkPreviewState {
    var data: LinkPreviewData?
    var mediaEndpoint: URL?
}

@MainActor
final class LinkPreviewStore {
    private let server: String
    private let transport: HTTPTransport
    private var states: [URL: LinkPreviewState] = [:]
    private var requests: [URL: Task<Void, Never>] = [:]
    private var readers: [URL: Int] = [:]
    private var endpoints: Task<((URL?, Bool), (URL?, Bool)), Never>?
    private var summalySource: (URL?, Bool) = (nil, false)
    private var mediaSource: (URL?, Bool) = (nil, false)
    private let retryDelay: Duration
    private var active = true

    init(server: String, transport: HTTPTransport? = nil, retryDelay: Duration = .seconds(2)) {
        self.retryDelay = retryDelay
        self.server = server
        if let transport { self.transport = transport }
        else {
            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            config.urlCache = nil
            config.httpMaximumConnectionsPerHost = 4
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--uitesting-workspace") { config.protocolClasses = [PreviewEmojiURLProtocol.self] }
            #endif
            self.transport = HTTPTransport(session: URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil),
                                           maximumResponseBytes: 65_536)
        }
    }

    func state(for url: URL) -> LinkPreviewState {
        if let state = states[url] { return state }
        if states.count >= 256, let unused = states.keys.first(where: { readers[$0] == nil }) { states[unused] = nil }
        let state = LinkPreviewState()
        states[url] = state
        return state
    }

    func watch(_ url: URL) async {
        guard active, !Task.isCancelled, MessageLinks.safeURL(url.absoluteString) != nil,
              MessageLink.target(url, serverURL: server) == nil else { return }
        readers[url, default: 0] += 1
        defer {
            readers[url, default: 1] -= 1
            if readers[url] == 0 {
                readers[url] = nil
                requests.removeValue(forKey: url)?.cancel()
            }
            if readers.isEmpty { endpoints?.cancel(); endpoints = nil }
        }
        let state = state(for: url)
        if requests[url] == nil {
            requests[url] = Task { [weak self] in
                guard let self else { return }
                var backoff = retryDelay
                while active && !Task.isCancelled {
                    let (summaly, media) = await sources()
                    guard active, !Task.isCancelled else { return }
                    state.mediaEndpoint = media
                    if state.data == nil, let summaly, let target = Self.proxyURL(endpoint: summaly, source: url) {
                        do {
                            var request = URLRequest(url: target)
                            request.setValue("application/json", forHTTPHeaderField: "Accept")
                            let (data, response) = try await transport.send(request, timeout: .seconds(10))
                            try HTTPTransport.check(data, response)
                            let preview = try JSONDecoder().decode(LinkPreviewData.self, from: data)
                            guard active, !Task.isCancelled else { return }
                            state.data = preview
                        } catch { /* 一時的な失敗ではURLのカードを残し、表示中だけ再試行する。 */ }
                    }
                    if summalySource.1 && mediaSource.1 && (state.data != nil || summaly == nil) { return }
                    do { try await Task.sleep(for: backoff) } catch { return }
                    backoff = min(backoff * 2, .seconds(30))
                }
            }
        }
        let idle = AsyncStream<Void> { _ in }
        for await _ in idle { }
    }

    private func sources() async -> (URL?, URL?) {
        if summalySource.1 && mediaSource.1 { return (summalySource.0, mediaSource.0) }
        if let endpoints {
            let result = await endpoints.value
            return (result.0.0, result.1.0)
        }
        let work = Task { [self] in
            async let summaly = Self.readEndpoint("summaly-endpoint", server: server, transport: transport, cached: summalySource)
            async let media = Self.readEndpoint("media-proxy-endpoint", server: server, transport: transport, cached: mediaSource)
            let result = await (summaly, media)
            if active && !Task.isCancelled {
                summalySource = result.0; mediaSource = result.1
                endpoints = nil
            }
            return result
        }
        endpoints = work
        let result = await work.value
        return (result.0.0, result.1.0)
    }

    private static func readEndpoint(_ path: String, server: String, transport: HTTPTransport,
                                     cached: (URL?, Bool)) async -> (URL?, Bool) {
        if cached.1 { return cached }
        guard let base = MessageLinks.safeURL(server) else { return (nil, true) }
        do {
            let (data, response) = try await transport.send(URLRequest(url: base.appendingPathComponent(path)), timeout: .seconds(5))
            try HTTPTransport.check(data, response)
            guard response.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("text/plain") == true,
                  let raw = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty, !raw.hasPrefix("//"),
                  let url = URL(string: raw, relativeTo: base)?.absoluteURL, validEndpoint(url) else { return (nil, true) }
            return (url, true)
        } catch { return (nil, false) }
    }

    private static func validEndpoint(_ url: URL) -> Bool {
        MessageLinks.safeURL(url.absoluteString) != nil &&
        (url.scheme == "https" || ["localhost", "127.0.0.1"].contains(url.host ?? ""))
    }

    static func proxyURL(endpoint: URL?, source: URL?) -> URL? {
        guard let endpoint, validEndpoint(endpoint), let source, MessageLinks.safeURL(source.absoluteString) != nil,
              var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { return nil }
        var query = (parts.queryItems ?? []).filter { !["url", "preview", "static"].contains($0.name) }
        query.append(URLQueryItem(name: "url", value: source.absoluteString))
        parts.queryItems = query
        return parts.url
    }

    func close() {
        active = false
        requests.values.forEach { $0.cancel() }
        endpoints?.cancel()
        requests = [:]; states = [:]; summalySource = (nil, false); mediaSource = (nil, false)
    }
}
