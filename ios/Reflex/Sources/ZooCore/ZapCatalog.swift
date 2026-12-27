import Foundation
import Observation

public struct ZapApp: Codable, Identifiable, Sendable {
    public let id: UUID
    public let name: String
    public let description: String?
    public let version: UUID
    public let consented: Bool
    public let scopes: [String]?
    public let origins: [String]?

    public init(id: UUID, name: String, description: String?, version: UUID, consented: Bool,
                scopes: [String]?, origins: [String]?) {
        self.id = id
        self.name = name
        self.description = description
        self.version = version
        self.consented = consented
        self.scopes = scopes
        self.origins = origins
    }

    public var path: String { "/api/zap/\(id.uuidString.lowercased())" }
}

public struct ZapLink: Identifiable, Sendable {
    public let id = UUID()
    public let appID: UUID
    public let preview: UUID?
    public let page: String?

    public static func loginCode(_ issued: String, state: String) -> String? {
        // OAuth の応答が既存のクエリの末尾に追加されるため、最後の値を照合する。
        guard let query = URLComponents(string: issued)?.queryItems,
              query.last(where: { $0.name == "state" })?.value == state,
              let code = query.last(where: { $0.name == "code" })?.value, !code.isEmpty
        else { return nil }
        return code
    }

    public static func assetExtension(_ path: String) -> String {
        guard let dot = path.lastIndex(of: ".") else { return "" }
        return String(path[path.index(after: dot)...])
    }

    // 同梱パスだけを照合し、クエリとフラグメントは再エンコードしない。
    public static func canonicalPage(_ route: String, files: [String: Data]) -> String? {
        let end = route.firstIndex(where: { $0 == "?" || $0 == "#" }) ?? route.endIndex
        var path = route[..<end]
        if path.hasPrefix("/") { path = path.dropFirst() }
        guard path.hasSuffix(".html") else { return nil }
        let asset = path.split(separator: "/", omittingEmptySubsequences: false)
            .filter { $0 != "." }.joined(separator: "/")
        guard files[asset] != nil else { return nil }
        return asset + route[end...]
    }

    public static func launchURL(_ route: String, origin: URL, files: [String: Data]) -> URL? {
        // 空白や日本語が混在しても Foundation が既存の %2B などを二重に変換しないようにする。
        let allowed = CharacterSet.urlQueryAllowed.union(CharacterSet(charactersIn: "%#"))
        guard let page = canonicalPage(route, files: files),
              let encoded = page.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: encoded, relativeTo: origin.appending(path: "/"))?.absoluteURL
    }

    public static func shareURL(server: URL, appID: UUID, page: String) -> URL? {
        let appURL = server.appending(path: "zap/\(appID.uuidString.lowercased())")
        guard !page.isEmpty else { return appURL }
        guard var parts = URLComponents(url: appURL, resolvingAgainstBaseURL: false) else { return nil }
        parts.queryItems = [URLQueryItem(name: "page", value: page)]
        // Web と Android のフォーム形式のクエリで「+」が空白に変わるのを防ぐ。
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url
    }

    public static func destination(_ incoming: URL) -> URL? {
        let url: URL
        if incoming.scheme == "zoo2-zap", incoming.host == "open",
           let raw = URLComponents(url: incoming, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "url" })?.value,
           let parsed = URL(string: raw) {
            url = parsed
        } else {
            url = incoming
        }
        guard url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.pathComponents.count == 3,
              url.pathComponents[1] == "zap", UUID(uuidString: url.pathComponents[2]) != nil
        else { return nil }
        return url
    }

    public init?(_ incoming: URL, server: URL) {
        guard let url = Self.destination(incoming), url.host == server.host,
              (url.port ?? 443) == (server.port ?? 443),
              let appID = UUID(uuidString: url.pathComponents[2]) else { return nil }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        let preview = query?.first(where: { $0.name == "preview" })?.value
        if let preview, UUID(uuidString: preview) == nil { return nil }
        self.appID = appID
        self.preview = preview.flatMap(UUID.init(uuidString:))
        self.page = query?.first(where: { $0.name == "page" })?.value
    }
}

@MainActor @Observable
public final class ZapCatalog {
    public struct Page: Decodable, Sendable {
        public let items: [ZapApp]
        public let next: String?

        public init(items: [ZapApp], next: String?) {
            self.items = items
            self.next = next
        }
    }

    public struct State: Encodable {
        public fileprivate(set) var apps: [ZapApp] = []
        public fileprivate(set) var next: String?
        public fileprivate(set) var loaded = false
        public fileprivate(set) var busy = false
        public fileprivate(set) var failed = false
    }

    public enum Action { case load }

    public private(set) var state = State()

    public init(initial: [ZapApp]? = nil) {
        if let initial {
            state.apps = initial
            state.loaded = true
        }
    }

    public func send(action: Action, fetch: @MainActor (String?) async throws -> Page) async {
        guard !state.busy, !state.loaded || state.next != nil else { return }
        state.busy = true
        defer { state.busy = false }
        do {
            let page = try await fetch(state.next)
            try Task.checkCancellation()
            state.apps.append(contentsOf: page.items)
            state.next = page.next
            state.loaded = true
            state.failed = false
        } catch is CancellationError {
        } catch { state.failed = true }
    }
}

@MainActor @Observable
public final class ZapLaunch<Runtime: AnyObject> {
    public enum Action {
        case open(UUID, preview: UUID?)
        case consent
    }

    public struct State: Encodable {
        public fileprivate(set) var app: ZapApp?
        public fileprivate(set) var busy = false
        public fileprivate(set) var failed = false
        public fileprivate(set) var running = false
    }

    public private(set) var state = State()
    public private(set) var runtime: Runtime?

    public init() {}

    public func send(action: Action, detail: @MainActor (UUID) async throws -> ZapApp,
                     run: @MainActor (ZapApp, Bool) async throws -> Runtime) async {
        guard !state.busy, runtime == nil else { return }
        state.busy = true
        state.failed = false
        defer { state.busy = false }
        do {
            let app: ZapApp
            let consent: Bool
            switch action {
            case .open(let id, let preview):
                state.app = nil
                if let preview {
                    app = ZapApp(id: id, name: "ZAP", description: nil, version: preview,
                                 consented: true, scopes: nil, origins: nil)
                } else {
                    app = try await detail(id)
                    guard app.id == id else { throw ZooError.invalidResponse }
                }
                try Task.checkCancellation()
                state.app = app
                guard app.consented else { return }
                consent = false
            case .consent:
                guard let current = state.app, !current.consented else { return }
                app = current
                consent = true
            }
            try Task.checkCancellation()
            runtime = try await run(app, consent)
            state.running = true
        } catch is CancellationError {
        } catch { state.failed = true }
    }

    public func checkAvailability(_ available: @MainActor (Runtime) async -> Bool) async {
        guard let runtime, !(await available(runtime)) else { return }
        state.failed = true
        state.running = false
    }
}
