import Foundation
import ZooCore

typealias LinkPreviewData = ZooCore.LinkPreviewData
typealias CachedLinkPreview = ZooCore.CachedLinkPreview
typealias LinkPreviewState = ZooCore.LinkPreviewState
typealias MediaProxyState = ZooCore.MediaProxyState
typealias LinkPreviewStore = ZooCore.LinkPreviewStore

extension HTTPTransport: PreviewTransport {
    func fetchPreview(_ request: URLRequest, timeout: Duration) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await send(request, timeout: timeout)
        try HTTPTransport.check(data, response)
        return (data, response)
    }
}

extension SyncSession: PreviewCache {
    func storedPreview(_ url: URL) async throws -> CachedLinkPreview? {
        try await cache.loadLinkPreview(url, lease: lease)
    }

    func storePreview(_ value: CachedLinkPreview, url: URL) async throws {
        try await cache.storeLinkPreview(value, for: url, lease: lease)
    }
}

extension LinkPreviewStore {
    convenience init(server: String, transport: HTTPTransport? = nil, sync: SyncSession? = nil, retryDelay: Duration = .seconds(2),
         now: @escaping @MainActor () -> Date = { .now }) {
        let source: HTTPTransport
        if let transport { source = transport }
        else {
            let config = URLSessionConfiguration.ephemeral
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            config.urlCache = nil
            config.httpMaximumConnectionsPerHost = 4
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--uitesting-workspace") { config.protocolClasses = [PreviewEmojiURLProtocol.self] }
            #endif
            source = HTTPTransport(session: URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil),
                                           maximumResponseBytes: 65_536)
        }
        self.init(server: server, source: source, cache: sync, retryDelay: retryDelay, now: now)
    }
}
