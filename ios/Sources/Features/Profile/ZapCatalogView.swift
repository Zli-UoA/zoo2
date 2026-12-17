import CoreImage.CIFilterBuiltins
import CryptoKit
import ImageIO

import CoreLocation
import PhotosUI
import SwiftUI
import WebKit

private struct ZapApp: Decodable, Identifiable, Sendable {
    let id: UUID
    let name: String
    let description: String?
    let version: UUID
    let consented: Bool
    let scopes: [String]?
    let origins: [String]?

    var path: String { "/api/zap/\(id.uuidString.lowercased())" }
}

func zapShareContent(_ argument: JSONValue?, href: String, timeline: Bool) -> String? {
    guard case .string(let text) = argument ?? .string(""),
          text.utf16.count <= (timeline ? 500 : 280), !text.contains("\0") else { return nil }
    let content = text + "\n" + href
    guard !timeline || content.unicodeScalars.count <= 1000 else { return nil }
    return content
}

func zapClipboardText(_ text: String) -> String? {
    text.utf16.count <= 4096 ? text : nil
}

// Swift String considers canonically equivalent strings equal. The SDK preserves exact keys.
struct ZapStorageKey: Hashable, Codable {
    let value: String

    init(_ value: String) { self.value = value }
    init(from decoder: Decoder) throws { value = try String(from: decoder) }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.value.utf8.elementsEqual(rhs.value.utf8) }
    func hash(into hasher: inout Hasher) { hasher.combine(Data(value.utf8)) }

    static func restore(_ data: Data) throws -> [Self: JSONValue] {
        let decoder = JSONDecoder()
        if let entries = try? decoder.decode([Self: JSONValue].self, from: data) { return entries }
        let previous = try decoder.decode([String: JSONValue].self, from: data)
        return Dictionary(uniqueKeysWithValues: previous.map { (Self($0.key), $0.value) })
    }
}

struct ZapLink: Identifiable {
    let id = UUID()
    let appID: UUID
    let preview: UUID?
    let page: String?

    static func loginCode(_ issued: String, state: String) -> String? {
        // OAuth appends its parameters after any query already on the callback URL.
        guard let query = URLComponents(string: issued)?.queryItems,
              query.last(where: { $0.name == "state" })?.value == state,
              let code = query.last(where: { $0.name == "code" })?.value, !code.isEmpty
        else { return nil }
        return code
    }

    static func assetExtension(_ path: String) -> String {
        guard let dot = path.lastIndex(of: ".") else { return "" }
        return String(path[path.index(after: dot)...])
    }

    // 同梱パスだけを照合し、クエリとフラグメントは再エンコードしない。
    static func canonicalPage(_ route: String, files: [String: Data]) -> String? {
        let end = route.firstIndex(where: { $0 == "?" || $0 == "#" }) ?? route.endIndex
        var path = route[..<end]
        if path.hasPrefix("/") { path = path.dropFirst() }
        guard path.hasSuffix(".html") else { return nil }
        let asset = path.split(separator: "/", omittingEmptySubsequences: false)
            .filter { $0 != "." }.joined(separator: "/")
        guard files[asset] != nil else { return nil }
        return asset + route[end...]
    }

    static func launchURL(_ route: String, origin: URL, files: [String: Data]) -> URL? {
        // 空白や日本語が混在しても Foundation が既存の %2B などを二重に変換しないようにする。
        let allowed = CharacterSet.urlQueryAllowed.union(CharacterSet(charactersIn: "%#"))
        guard let page = canonicalPage(route, files: files),
              let encoded = page.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: encoded, relativeTo: origin.appending(path: "/"))?.absoluteURL
    }

    static func shareURL(server: URL, appID: UUID, page: String) -> URL? {
        let appURL = server.appending(path: "zap/\(appID.uuidString.lowercased())")
        guard !page.isEmpty else { return appURL }
        guard var parts = URLComponents(url: appURL, resolvingAgainstBaseURL: false) else { return nil }
        parts.queryItems = [URLQueryItem(name: "page", value: page)]
        // Web と Android のフォーム形式のクエリで「+」が空白に変わるのを防ぐ。
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url
    }

    static func destination(_ incoming: URL) -> URL? {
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

    init?(_ incoming: URL, server: URL) {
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

struct ZapCatalogView: View {
    let api: APIClient
    let user: Person
    var link: ZapLink?
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var apps: [ZapApp] = []
    @State private var next: String?
    @State private var loaded = false
    @State private var busy = false
    @State private var failed = false

    #if DEBUG
    static func capture(api: APIClient, workspace: WorkspaceStore) -> Self {
        var view = Self(api: api, user: workspace.user, workspace: workspace)
        // 初回の task が通信を始める前に、取得済みの一覧を渡す。
        view._apps = State(initialValue: [
            ZapApp(id: UUID(uuidString: "00000000-0000-4000-8000-000000000001")!,
                   name: "予定ボード", description: "みんなの予定を確認します",
                   version: UUID(uuidString: "00000000-0000-4000-8000-000000000002")!,
                   consented: false, scopes: [], origins: []),
        ])
        view._loaded = State(initialValue: true)
        return view
    }
    #endif

    private struct Page: Decodable, Sendable {
        let items: [ZapApp]
        let next: String?
    }

    var body: some View {
        NavigationStack {
            if let link {
                ZapLaunchView(api: api, user: user, id: link.appID, preview: link.preview, page: link.page, workspace: workspace, close: { dismiss() })
                    .id(link.id)
            } else {
                List {
                    if failed { Button("再試行") { Task { await load(after: next) } } }
                    else if !loaded { ProgressView("読み込み中…") }
                    else if apps.isEmpty && next == nil { Text("利用できるミニアプリはありません。") }
                    ForEach(apps) { app in
                        NavigationLink {
                            ZapLaunchView(api: api, user: user, id: app.id, workspace: workspace, close: { dismiss() })
                        } label: {
                            VStack(alignment: .leading) {
                                Text(app.name)
                                if let description = app.description, !description.isEmpty {
                                    Text(description).font(.subheadline).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    if let next, !failed {
                        Button("さらに表示") { Task { await load(after: next) } }.disabled(busy)
                    }
                }
                .navigationTitle("ZAP")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
                .task { if !loaded { await load() } }
            }
        }
    }

    private func load(after: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let data = try await api.data("/api/zap", query: after.map { ["after": $0] } ?? [:])
            let page = try JSONDecoder().decode(Page.self, from: data)
            try Task.checkCancellation()
            apps = after == nil ? page.items : apps + page.items
            next = page.next
            loaded = true
            failed = false
        } catch is CancellationError {
        } catch {
            failed = true
        }
    }
}

private struct ZapLaunchView: View {
    let api: APIClient
    let user: Person
    let id: UUID
    var preview: UUID?
    var page: String?
    let workspace: WorkspaceStore
    let close: () -> Void
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @State private var app: ZapApp?
    @State private var runtime: ZapHost?
    @State private var failed = false
    @State private var busy = false
    @State private var photo: PhotosPickerItem?
    @State private var consentTask: Task<Void, Never>?
    @State private var wasBackgrounded = false

    var body: some View {
        Group {
            if let runtime, !failed {
                ZapWebView(host: runtime)
                    .overlay {
                        if let loading = runtime.loading {
                            ProgressView(loading).padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                        }
                    }
                    .onChange(of: colorScheme) { _, value in runtime.appearance(dark: value == .dark) }
                    .onChange(of: scenePhase) { _, value in
                        runtime.visibility(value == .active)
                        if value == .background { wasBackgrounded = true }
                        if value == .active && wasBackgrounded {
                            wasBackgrounded = false
                            Task { if !(await runtime.available()) { failed = true } }
                        }
                    }
                    .photosPicker(isPresented: Binding(get: { runtime.pickingPhoto }, set: { runtime.pickingPhoto = $0 }),
                                  selection: $photo, matching: .images)
                    .onChange(of: photo) { _, value in
                        guard let value else { return }
                        Task {
                            await runtime.selectedPhoto(value)
                            photo = nil
                        }
                    }
                    .onChange(of: runtime.pickingPhoto) { _, active in
                        if !active && photo == nil { runtime.cancelPhoto() }
                    }
                    .sheet(isPresented: Binding(get: { runtime.image != nil }, set: { if !$0 { runtime.image = nil } })) {
                        if let image = runtime.image {
                            NavigationStack {
                                Image(uiImage: image).resizable().scaledToFit().padding()
                                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { runtime.image = nil } } }
                            }
                        }
                    }
                    .sheet(isPresented: Binding(get: { runtime.choosingChannel }, set: { runtime.choosingChannel = $0 }),
                           onDismiss: { runtime.finishChannelSelection() }) {
                        ZapChannelPicker(workspace: workspace) { channel in
                            runtime.selectChannel(channel)
                        }
                    }
                    .overlay(alignment: .bottom) {
                        if let toast = runtime.toast {
                            Text(toast).padding().background(.regularMaterial, in: Capsule()).padding()
                                .allowsHitTesting(false)
                        }
                    }
                    .onDisappear { runtime.shutdown() }
                    .confirmationDialog(runtime.prompt?.title ?? "", isPresented: Binding(
                        get: { runtime.prompt != nil },
                        set: { if !$0 { runtime.completePrompt(-1) } }
                    ), titleVisibility: .visible) {
                        ForEach(Array((runtime.prompt?.choices ?? []).enumerated()), id: \.offset) { index, choice in
                            Button(choice) { runtime.completePrompt(index) }
                        }
                        Button("キャンセル", role: .cancel) { runtime.completePrompt(-1) }
                    } message: {
                        Text(runtime.prompt?.message ?? "")
                    }
            } else if failed {
                ContentUnavailableView("ミニアプリを開けませんでした", systemImage: "exclamationmark.circle")
            } else if let app, !app.consented {
                List {
                    Section("要求する権限") {
                        Text("ミニアプリ内に画面を表示する")
                        ForEach(app.scopes ?? [], id: \.self) { Text(zapScopeLabel($0)) }
                        ForEach(app.origins ?? [], id: \.self) { Text($0) }
                    }
                    Button("許可する") {
                        consentTask = Task { await open(app, consent: true) }
                    }.disabled(busy)
                }
            } else {
                ProgressView("読み込み中…")
            }
        }
        .navigationTitle(runtime?.title ?? app?.name ?? "ZAP")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(runtime?.barColor ?? Color.clear, for: .navigationBar)
        .navigationBarBackButtonHidden(runtime?.canGoBack == true)
        .toolbar {
            if let runtime, runtime.canGoBack {
                ToolbarItem(placement: .navigation) {
                    Button("戻る", systemImage: "chevron.backward") { runtime.back() }
                }
            }
            ToolbarItem(placement: .primaryAction) { Button("閉じる", action: close) }
        }
        .onDisappear { consentTask?.cancel() }
        .task {
            let appID = id.uuidString.lowercased()
            do {
                if let preview {
                    await open(ZapApp(id: id, name: "ZAP", description: nil, version: preview,
                                       consented: true, scopes: nil, origins: nil))
                } else {
                    let detail: ZapApp = try await api.get("/api/zap/\(appID)")
                    app = detail
                    if detail.consented { await open(detail) }
                }
            } catch is CancellationError {
            } catch { failed = true }
        }
    }

    private func open(_ app: ZapApp, consent: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let version = app.version.uuidString.lowercased()
        do {
            if consent { _ = try await api.data(app.path + "/consent", method: "POST", body: ["version": .string(version)]) }
            try Task.checkCancellation()
            let data: Data
            if preview != nil {
                data = try await api.data(app.path + "/versions/\(version)/preview", method: "POST")
            } else {
                data = try await api.data(app.path + "/run", method: "POST", body: ["version": .string(version)])
            }
            let response = try JSONDecoder().decode(ZapBundleResponse.self, from: data)
            let host = try ZapHost(api: api, app: app, user: user, bundle: response.package,
                                   webOrigin: response.web_origin, workspace: workspace, preview: preview != nil)
            do {
                try Task.checkCancellation()
                try await host.prepare(dark: colorScheme == .dark, page: page)
                try Task.checkCancellation()
            } catch {
                host.shutdown()
                throw error
            }
            runtime = host
        } catch is CancellationError {
        } catch { failed = true }
    }
}

private struct ZapChannelPicker: View {
    let workspace: WorkspaceStore
    let selection: (Channel?) -> Void
    @State private var search = ""

    private var destinations: [Channel] {
        workspace.channels.filter { channel in
            !channel.is_dm && workspace.canForward(to: channel) &&
            (search.isEmpty || workspace.name(for: channel).localizedCaseInsensitiveContains(search))
        }
    }

    var body: some View {
        NavigationStack {
            List(destinations) { channel in
                Button { selection(channel) } label: {
                    Label(workspace.name(for: channel), systemImage: channel.symbol)
                }
            }
            .overlay {
                if destinations.isEmpty {
                    Text(search.isEmpty ? "投稿できるチャンネルがありません" : "一致するチャンネルがありません")
                }
            }
            .navigationTitle("投稿先")
            .searchable(text: $search, prompt: "チャンネルを検索")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { selection(nil) } }
            }
        }
    }
}

private struct ZapBundleResponse: Decodable, Sendable {
    let package: ZapBundle
    let web_origin: String?
}

private struct ZapBundle: Decodable, Sendable {
    struct Manifest: Decodable, Sendable {
        let api: Int
        let entry: String
        let bytes: Int
        let sha256: String
        let scopes: [String]?
        let origins: [String]?
    }

    static let types = [
        "html": "text/html", "css": "text/css", "js": "text/javascript", "mjs": "text/javascript",
        "json": "application/json", "svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg",
        "jpeg": "image/jpeg", "gif": "image/gif", "avif": "image/avif", "webp": "image/webp",
        "woff": "font/woff", "woff2": "font/woff2", "ttf": "font/ttf", "mp3": "audio/mpeg",
        "mp4": "video/mp4", "wasm": "application/wasm",
    ]
    let manifest: Manifest
    let files: [String: String]

    func verifiedFiles() throws -> [String: Data] {
        guard manifest.api == 2, (1...256).contains(files.count), manifest.entry.hasSuffix(".html") else {
            throw ZapError("ZAP_INTEGRITY")
        }
        var bytes = 0
        var index = ""
        var decoded: [String: Data] = [:]
        for path in files.keys.sorted() {
            guard path.utf8.count <= 240, path != ".", path != "..",
                  path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                      $0 != "." && $0 != ".." && $0.range(of: "^[a-zA-Z0-9._-]{1,64}$", options: .regularExpression) != nil
                  }),
                  Self.types[ZapLink.assetExtension(path)] != nil,
                  let raw = files[path], raw.utf8.count <= 5_592_408,
                  let data = Data(base64Encoded: raw), data.base64EncodedString() == raw
            else { throw ZapError("ZAP_INTEGRITY") }
            bytes += data.count
            guard bytes <= 4 * 1024 * 1024 else { throw ZapError("ZAP_INTEGRITY") }
            decoded[path] = data
            index += "\(path)\n\(Self.digest(data))\n"
        }
        guard decoded[manifest.entry]?.isEmpty == false, bytes == manifest.bytes,
              Self.digest(Data(index.utf8)) == manifest.sha256 else { throw ZapError("ZAP_INTEGRITY") }
        return decoded
    }

    static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

func zapShareQR(_ href: String) throws -> CGImage {
    // Android の ZXing と同じ誤り訂正 L。共有 URL はバイトモードで最大 Version 40。
    guard href.utf8.count <= 2953 else { throw ZapError("ZAP_PAYLOAD_LIMIT") }
    let filter = CIFilter.qrCodeGenerator()
    filter.correctionLevel = "L"
    filter.message = Data(href.utf8)
    guard let image = filter.outputImage,
          let cg = CIContext().createCGImage(image, from: image.extent)
    else { throw ZapError("ZAP_FAILED") }
    return cg
}

struct ZapError: Error { let code: String; init(_ code: String) { self.code = code } }

private struct ZapWebView: UIViewRepresentable {
    let host: ZapHost
    func makeUIView(context: Context) -> WKWebView { host.webView! }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Void) {
        view.stopLoading()
        view.configuration.userContentController.removeScriptMessageHandler(forName: "zap", contentWorld: .page)
    }
}

private final class ZapAssetHandler: NSObject, WKURLSchemeHandler {
    let origin: URL
    let files: [String: Data]

    init(origin: URL, files: [String: Data]) { self.origin = origin; self.files = files }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, task.request.httpMethod == "GET",
              let path = path(url), let data = files[path], let type = ZapBundle.types[ZapLink.assetExtension(path)]
        else {
            task.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        let source = origin.absoluteString
        let csp = "default-src 'none'; script-src \(source) 'unsafe-inline' 'wasm-unsafe-eval'; "
            + "style-src \(source) 'unsafe-inline'; img-src \(source) data: blob:; font-src \(source) data:; "
            + "media-src \(source) blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; "
            + "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": type, "Content-Length": String(data.count), "Content-Security-Policy": csp,
            "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*", "X-DNS-Prefetch-Control": "off",
        ])!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    func path(_ url: URL) -> String? {
        guard url.scheme == origin.scheme, url.host == origin.host, url.user == nil, url.password == nil, url.port == nil,
              let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
        else { return nil }
        let asset = String(path.dropFirst())
        return files[asset] == nil ? nil : asset
    }
}

private func zapScopeLabel(_ scope: String) -> String {
    switch scope {
    case "network": "アプリが宣言した外部サービスと通信する"
    case "profile": "Zoo の表示名を読み取る"
    case "clipboard": "クリップボードにアクセスする"
    case "location": "現在地を取得する"
    case "media": "画像の選択・表示・コードの読み取り"
    case "share": "ミニアプリの起動リンクを共有する"
    case "notify": "Zoo 内に通知を表示する"
    case "login": "ミニアプリ用のサインインコードを発行する"
    default: scope
    }
}

@MainActor
private final class ZapMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var host: ZapHost?

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let host, let url = message.frameInfo.request.url, message.frameInfo.isMainFrame,
              host.assets.path(url)?.hasSuffix(".html") == true,
              message.webView === host.webView,
              let raw = message.body as? String, raw.utf8.count <= 400_000,
              let call = try? JSONDecoder().decode(ZapHost.Call.self, from: Data(raw.utf8))
        else {
            replyHandler(nil, "ZAP_INVALID_MESSAGE")
            return
        }
        host.receive(call, reply: replyHandler)
    }
}

// Fragment changes and history.pushState do not finish a document navigation.
@MainActor @Observable
final class ZapBackHistory {
    private(set) var canGoBack = false
    @ObservationIgnored private var observation: NSKeyValueObservation?
    @ObservationIgnored private weak var browser: WKWebView?

    init(_ browser: WKWebView) {
        self.browser = browser
        canGoBack = browser.canGoBack
        observation = browser.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self, let browser = self.browser else { return }
                self.canGoBack = browser.canGoBack
            }
        }
    }

    func stop() {
        observation?.invalidate()
        observation = nil
        browser = nil
        canGoBack = false
    }
}

@MainActor @Observable
private final class ZapHost: NSObject, WKNavigationDelegate, WKUIDelegate {
    struct Call: Decodable {
        let type: String
        let method: String?
        let args: [String: JSONValue]?
    }

    struct Prompt {
        let title: String
        let message: String
        let choices: [String]
        let continuation: CheckedContinuation<Int, Never>
    }

    private static let scopes = [
        "request": "network", "uploadFile": "network", "downloadFile": "network", "connectSocket": "network",
        "getUserProfile": "profile", "setClipboardData": "clipboard", "getClipboardData": "clipboard",
        "chooseImage": "media", "previewImage": "media", "scanCode": "media", "share": "share",
        "getLocation": "location", "notify": "notify", "login": "login",
    ]
    private let api: APIClient
    private let app: ZapApp
    private let user: Person
    private let bundle: ZapBundle
    private let preview: Bool
    let assets: ZapAssetHandler
    private let storageKey: String
    private var local: [ZapStorageKey: JSONValue] = [:]
    private var grants: Set<String> = []
    private var dark = false
    private var inFlight = 0
    private var previousNotice: Date?
    private let workspace: WorkspaceStore
    private var tasks: [UUID: Task<Void, Never>] = [:]
    private var active = true
    private var photoResult: CheckedContinuation<Data?, Never>?
    private var channelResult: CheckedContinuation<Channel?, Never>?
    private var selectedChannel: Channel?
    var choosingChannel = false
    private(set) var toast: String?
    private var toastRemoval: Task<Void, Never>?
    var pickingPhoto = false
    var image: UIImage?
    var loading: String?
    private let location = ZapLocation()
    var barColor: Color?

    private(set) var webView: WKWebView?
    private var history: ZapBackHistory?
    var canGoBack: Bool { history?.canGoBack == true }
    private(set) var prompt: Prompt?
    private(set) var title: String

    private let webOrigin: String?

    init(api: APIClient, app: ZapApp, user: Person, bundle: ZapBundle, webOrigin: String?,
         workspace: WorkspaceStore, preview: Bool) throws {
        self.api = api
        self.app = app
        self.user = user
        self.bundle = bundle
        self.webOrigin = webOrigin
        self.preview = preview
        self.workspace = workspace
        self.title = app.name
        let origin = URL(string: "zap-app://\(UUID().uuidString.lowercased())")!
        assets = ZapAssetHandler(origin: origin, files: try bundle.verifiedFiles())
        storageKey = "zap." + ZapBundle.digest(try JSONEncoder().encode([api.settings.server, user.id, app.id.uuidString]))
        if !preview, let saved = UserDefaults.standard.data(forKey: storageKey) {
            local = try ZapStorageKey.restore(saved)
        }
    }

    func prepare(dark: Bool, page: String?) async throws {
        self.dark = dark
        let rules = [
            ["trigger": ["url-filter": ".*"], "action": ["type": "block"]],
            ["trigger": ["url-filter": "^zap-app://\(assets.origin.host!)/"],
             "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^(data|blob):"], "action": ["type": "ignore-previous-rules"]],
        ]
        let data = try JSONSerialization.data(withJSONObject: rules)
        let store = WKContentRuleListStore.default()!
        guard let ruleList = try await store.compileContentRuleList(
            forIdentifier: "zap-" + assets.origin.host!, encodedContentRuleList: String(decoding: data, as: UTF8.self)
        ) else { throw ZapError("ZAP_BLOCKER_MISSING") }
        // The installed rule list remains attached to the web view after removing its on-disk entry.
        try await store.removeContentRuleList(forIdentifier: "zap-" + assets.origin.host!)
        try Task.checkCancellation()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.setURLSchemeHandler(assets, forURLScheme: "zap-app")
        let bridge = ZapMessageHandler()
        bridge.host = self
        guard let bridgeURL = Bundle.main.url(forResource: "zap-bridge", withExtension: "js") else {
            throw ZapError("ZAP_BRIDGE_MISSING")
        }
        let script = try String(contentsOf: bridgeURL, encoding: .utf8)
        configuration.userContentController.add(ruleList)
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "zap")
        configuration.userContentController.addUserScript(WKUserScript(
            source: script, injectionTime: .atDocumentStart, forMainFrameOnly: false
        ))
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.navigationDelegate = self
        browser.uiDelegate = self
        browser.allowsBackForwardNavigationGestures = true
        webView = browser
        history = ZapBackHistory(browser)
        let entry = assets.origin.appending(path: bundle.manifest.entry)
        let target = page.flatMap { ZapLink.launchURL($0, origin: assets.origin, files: assets.files) }
        browser.load(URLRequest(url: target.flatMap { assets.path($0)?.hasSuffix(".html") == true ? $0 : nil } ?? entry))
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame == true, action.request.httpMethod == "GET",
              let url = action.request.url, assets.path(url)?.hasSuffix(".html") == true else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    func back() { webView?.goBack() }

    private func emit(_ value: [String: JSONValue]) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        webView?.callAsyncJavaScript("window.zapReceive(value)", arguments: [
            "value": (try? JSONSerialization.jsonObject(with: data)) ?? [:],
        ], in: nil, in: .page, completionHandler: nil)
    }

    func appearance(dark: Bool) {
        self.dark = dark
        emit(["type": .string("appearance"), "theme": .string(dark ? "dark" : "light"),
              "language": .string(Locale.current.identifier)])
    }

    func visibility(_ visible: Bool) { emit(["type": .string("visibility"), "visible": .bool(visible)]) }

    func receive(_ call: Call, reply: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        if call.type == "ready" {
            appearance(dark: dark)
            reply("null", nil)
            return
        }
        guard active, call.type == "call", let method = call.method, inFlight < 16 else {
            reply(nil, "ZAP_BUSY")
            return
        }
        inFlight += 1
        let id = UUID()
        tasks[id] = Task {
            defer { inFlight -= 1; tasks.removeValue(forKey: id) }
            do {
                let value = try await invoke(method, args: call.args ?? [:])
                reply(String(decoding: try JSONEncoder().encode(value), as: UTF8.self), nil)
            } catch {
                reply(nil, (error as? ZapError)?.code ?? "ZAP_FAILED")
            }
        }
    }

    func available() async -> Bool {
        if preview { return true }
        do {
            try await check("runtime")
            return true
        } catch ZooError.rejected(let status, _) {
            return status != 401 && status != 403 && status != 404 && status != 409
        } catch ZooError.expiredSession {
            return false
        } catch {
            return true
        }
    }

    private func check(_ permission: String) async throws {
        guard active else { throw ZapError("ZAP_CANCELLED") }
        guard !preview else { throw ZapError("ZAP_PREVIEW_ONLY") }
        _ = try await api.data(app.path + "/run", method: "POST", body: [
            "version": .string(app.version.uuidString.lowercased()), "check": .string(permission),
        ])
        guard active else { throw ZapError("ZAP_CANCELLED") }
        try Task.checkCancellation()
    }

    private func choose(_ title: String, _ message: String, _ choices: [String]) async -> Int {
        guard active, prompt == nil, channelResult == nil else { return -1 }
        return await withCheckedContinuation { continuation in
            prompt = Prompt(title: title, message: message, choices: choices, continuation: continuation)
        }
    }

    func completePrompt(_ index: Int) {
        let current = prompt
        prompt = nil
        current?.continuation.resume(returning: index)
    }

    private func confirm(_ message: String) async throws {
        guard await choose(app.name, message, ["許可する"]) == 0 else { throw ZapError("ZAP_CANCELLED") }
    }

    func selectChannel(_ channel: Channel?) {
        selectedChannel = channel
        choosingChannel = false
    }

    func finishChannelSelection() {
        let result = channelResult
        let channel = selectedChannel
        channelResult = nil
        selectedChannel = nil
        result?.resume(returning: channel)
    }

    func shutdown() {
        active = false
        history?.stop()
        selectChannel(nil)
        finishChannelSelection()
        toastRemoval?.cancel()
        completePrompt(-1)
        cancelPhoto()
        location.cancel()
        for task in tasks.values { task.cancel() }
        webView?.stopLoading()
    }

    func cancelPhoto() {
        let previous = photoResult
        photoResult = nil
        previous?.resume(returning: nil)
    }

    func selectedPhoto(_ item: PhotosPickerItem) async {
        let previous = photoResult
        photoResult = nil
        let data = try? await item.loadTransferable(type: Data.self)
        previous?.resume(returning: data)
    }

    private func readPhoto() async throws -> Data {
        try await confirm(zapScopeLabel("media"))
        try await check("media")
        guard photoResult == nil else { throw ZapError("ZAP_BUSY") }
        let data: Data? = await withCheckedContinuation { result in
            photoResult = result
            pickingPhoto = true
        }
        try await check("media")
        guard let data, data.count <= 16 * 1024 * 1024,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let reduced = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 768,
              ] as CFDictionary),
              let jpeg = UIImage(cgImage: reduced).jpegData(compressionQuality: 0.74),
              jpeg.count <= 256 * 1024 else { throw ZapError("ZAP_INVALID_IMAGE") }
        return jpeg
    }

    private func invoke(_ method: String, args: [String: JSONValue]) async throws -> JSONValue {
        func string(_ key: String, limit: Int = 2048) -> String {
            if case .string(let value) = args[key] { return String(value.prefix(limit)) }
            return ""
        }
        let version = JSONValue.string(app.version.uuidString.lowercased())
        let declared = bundle.manifest.scopes ?? []
        if let scope = Self.scopes[method] {
            guard grants.contains(scope) else { throw ZapError("ZAP_PERMISSION_DENIED") }
            if scope != "network" { try await check(scope) }
        }
        switch method {
        case "authorize":
            let scope = string("scope")
            guard declared.contains(scope) else { throw ZapError("ZAP_PERMISSION_DENIED") }
            try await check(scope)
            let detail = scope == "network" ? "\n" + (bundle.manifest.origins ?? []).joined(separator: "\n") : ""
            guard prompt == nil, channelResult == nil else { throw ZapError("ZAP_BUSY") }
            guard await choose(app.name, zapScopeLabel(scope) + detail, ["許可する"]) == 0 else { return .bool(false) }
            try await check(scope)
            grants.insert(scope)
            return .bool(true)
        case "getSetting":
            return .object(Dictionary(uniqueKeysWithValues: declared.map { ($0, .bool(grants.contains($0))) }))
        case "validatePage":
            guard case .string(let path) = args["path"] else { return .bool(false) }
            return .bool(path.hasSuffix(".html") && assets.files[path] != nil)
        case "readAssetChunk":
            guard case .string(let path) = args["path"],
                  path.hasSuffix(".json") || path.hasSuffix(".wasm"),
                  let data = assets.files[path],
                  case .number(let position) = args["offset"], let offset = Int(exactly: position),
                  (0...data.count).contains(offset) else { throw ZapError("ZAP_INVALID_ASSET") }
            let end = min(offset + 192 * 1024, data.count)
            return .string(data.subdata(in: offset..<end).base64EncodedString())
        case "getSystemInfo":
            return .object(["platform": .string("ios"), "os": .string(UIDevice.current.systemVersion),
                            "theme": .string(dark ? "dark" : "light"), "language": .string(Locale.current.identifier),
                            "safeArea": .object(["top": .number(0), "right": .number(0), "bottom": .number(0), "left": .number(0)])])
        case "setNavigationBarTitle":
            title = string("title", limit: 80)
        case "setNavigationBarColor":
            let hex = string("color", limit: 8)
            guard hex.count == 7, hex.hasPrefix("#"), let rgb = UInt32(hex.dropFirst(), radix: 16)
            else { throw ZapError("ZAP_INVALID_COLOR") }
            barColor = Color(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255)
        case "showModal":
            let answer = await choose(string("title", limit: 120), string("content", limit: 2000), ["OK"])
            return .object(["confirm": .bool(answer == 0)])
        case "showActionSheet":
            guard case .array(let items) = args["items"] else { throw ZapError("ZAP_INVALID_ARGUMENT") }
            let labels = items.prefix(8).compactMap { if case .string(let text) = $0 { String(text.prefix(80)) } else { nil } }
            return .object(["tapIndex": .number(Double(await choose(app.name, "", labels)))])
        case "showToast":
            toastRemoval?.cancel()
            toast = string("title", limit: 160)
            toastRemoval = Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled else { return }
                self?.toast = nil
            }
        case "notify":
            guard prompt == nil, channelResult == nil else { throw ZapError("ZAP_BUSY") }
            if let previousNotice, Date().timeIntervalSince(previousNotice) < 10 { throw ZapError("ZAP_BUSY") }
            previousNotice = Date()
            _ = await choose(app.name, string("title", limit: 160), ["OK"])
        case "showLoading":
            loading = string("title", limit: 120)
        case "hideLoading":
            loading = nil
        case "setStorage", "getStorage", "removeStorage", "clearStorage", "getStorageInfo":
            let key: ZapStorageKey
            if case .string(let value) = args["key"] {
                guard value.utf16.count <= 96 else { throw ZapError("ZAP_INVALID_ARGUMENT") }
                key = ZapStorageKey(value)
            } else {
                key = ZapStorageKey("")
            }
            let limit = 128 * 1024
            if method == "getStorage" { return local[key] ?? .null }
            if method == "getStorageInfo" {
                return .object(["keys": .array(local.keys.map(\.value).sorted().map(JSONValue.string)),
                                "bytes": .number(Double(try JSONEncoder().encode(local).count)), "limit": .number(Double(limit))])
            }
            var entries = local
            if method == "setStorage" { entries[key] = args["data"] ?? .null }
            else if method == "removeStorage" { entries.removeValue(forKey: key) }
            else { entries.removeAll() }
            let encoded = try JSONEncoder().encode(entries)
            guard encoded.count <= limit else { throw ZapError("ZAP_STORAGE_LIMIT") }
            local = entries
            if !preview { UserDefaults.standard.set(encoded, forKey: storageKey) }
        case "request", "uploadFile", "downloadFile", "connectSocket":
            guard case .string(let url) = args["url"], url.utf8.count <= 2_048 else {
                throw ZapError("ZAP_INVALID_ARGUMENT")
            }
            var body: [String: JSONValue] = ["version": version, "url": .string(url)]
            if method == "connectSocket" {
                body["messages"] = args["messages"] ?? .array([])
                body["receive"] = args["receive"] ?? .number(1)
            } else {
                let verb = string("method")
                body["method"] = .string(method == "uploadFile" ? "POST" : method == "downloadFile" || verb.isEmpty ? "GET" : verb)
                body["body"] = args["body"]
                body["content_type"] = args["contentType"]
            }
            let data = try await api.data(app.path + (method == "connectSocket" ? "/socket" : "/request"), method: "POST", body: body)
            return try JSONDecoder().decode(JSONValue.self, from: data)
        case "getUserProfile":
            return .object(["displayName": .string(user.name)])
        case "login":
            let redirect = string("redirectUri")
            let challenge = string("codeChallenge", limit: 44)
            guard let url = URL(string: redirect), url.scheme == "https", url.user == nil,
                  let host = url.host, challenge.count == 43 else { throw ZapError("ZAP_INVALID_ARGUMENT") }
            try await confirm(zapScopeLabel("login") + "\n" + host)
            try await check("login")
            let state = UUID().uuidString
            let data = try await api.data("/api/apps/oauth/authorize", method: "POST", body: [
                "app_id": .string(app.id.uuidString.lowercased()), "redirect_uri": .string(redirect),
                "code_challenge": .string(challenge), "scopes": .array([]), "state": .string(state),
            ])
            let result = try JSONDecoder().decode([String: JSONValue].self, from: data)
            guard case .string(let issued) = result["redirect_uri"],
                  let code = ZapLink.loginCode(issued, state: state)
            else { throw ZapError("ZAP_FAILED") }
            return .object(["code": .string(code)])
        case "getClipboardData", "setClipboardData":
            try await confirm(zapScopeLabel("clipboard"))
            try await check("clipboard")
            if method == "getClipboardData" { return .string(String((UIPasteboard.general.string ?? "").prefix(4096))) }
            guard case .string(let text) = args["data"], let validated = zapClipboardText(text)
            else { throw ZapError("ZAP_INVALID_ARGUMENT") }
            UIPasteboard.general.string = validated
        case "share":
            let server = try ConnectionSettings.secureURL(webOrigin ?? api.settings.server)
            let page: String
            if let argument = args["url"] {
                guard case .string(let value) = argument, value.utf8.count <= 2048
                else { throw ZapError("ZAP_INVALID_ARGUMENT") }
                guard let route = value.isEmpty ? "" : ZapLink.canonicalPage(value, files: assets.files)
                else { throw ZapError("ZAP_INVALID_ROUTE") }
                page = route
            } else {
                page = ""
            }
            guard let href = ZapLink.shareURL(server: server, appID: app.id, page: page)?.absoluteString
            else { throw ZapError("ZAP_INVALID_ARGUMENT") }
            switch string("target") {
            case "qr":
                let cg = try zapShareQR(href)
                let size = cg.width
                var pixels = [UInt8](repeating: 255, count: size * size)
                pixels.withUnsafeMutableBytes { memory in
                    let context = CGContext(data: memory.baseAddress, width: size, height: size,
                                            bitsPerComponent: 8, bytesPerRow: size, space: CGColorSpaceCreateDeviceGray(),
                                            bitmapInfo: CGImageAlphaInfo.none.rawValue)
                    context?.draw(cg, in: CGRect(x: 0, y: 0, width: size, height: size))
                }
                let qr = (0..<size).map { row in JSONValue.array((0..<size).map { .bool(pixels[row * size + $0] < 128) }) }
                return .object(["url": .string(href), "qr": .array(qr)])
            case "timeline":
                guard let content = zapShareContent(args["text"], href: href, timeline: true)
                else { throw ZapError("ZAP_INVALID_ARGUMENT") }
                try await confirm("Zoo のタイムラインに投稿\n\n" + content)
                try await check("share")
                _ = try await api.data("/api/home", method: "POST", body: [
                    "visibility": .string("local"), "apub": .bool(false), "content": .string(content),
                ])
            case "channel":
                guard let content = zapShareContent(args["text"], href: href, timeline: false)
                else { throw ZapError("ZAP_INVALID_ARGUMENT") }
                guard active, prompt == nil, channelResult == nil else { throw ZapError("ZAP_BUSY") }
                let destination: Channel? = await withCheckedContinuation { result in
                    channelResult = result
                    choosingChannel = true
                }
                guard let destination else { throw ZapError("ZAP_CANCELLED") }
                try await confirm(workspace.name(for: destination) + "\n" + content)
                try await check("share")
                guard let current = workspace.channels.first(where: { $0.id == destination.id }),
                      !current.is_dm, workspace.canForward(to: current)
                else { throw ZapError("ZAP_PERMISSION_DENIED") }
                _ = try await api.data("/api/messages", method: "POST", body: [
                    "id": .string(UUID().uuidString.lowercased()), "channel_id": .string(current.id),
                    "content": .string(content),
                ])
            case "", "link":
                guard await choose(app.name, href, ["起動リンクをコピー"]) == 0 else { throw ZapError("ZAP_CANCELLED") }
                try await check("share")
                UIPasteboard.general.string = href
            default: throw ZapError("ZAP_UNSUPPORTED")
            }
            return .object(["url": .string(href)])
        case "chooseImage":
            let jpeg = try await readPhoto()
            let body = jpeg.base64EncodedString()
            try await check("media")
            return .object(["body": .string(body), "contentType": .string("image/jpeg")])
        case "scanCode":
            let jpeg = try await readPhoto()
            guard let image = CIImage(data: jpeg),
                  let scanner = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: nil),
                  let result = (scanner.features(in: image).first as? CIQRCodeFeature)?.messageString
            else { throw ZapError("ZAP_INVALID_IMAGE") }
            try await check("media")
            return .object(["result": .string(result)])
        case "previewImage":
            guard let bytes = Data(base64Encoded: string("body", limit: 350_000)), bytes.count <= 256 * 1024,
                  let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceThumbnailMaxPixelSize: 1024,
                  ] as CFDictionary) else { throw ZapError("ZAP_INVALID_IMAGE") }
            image = UIImage(cgImage: thumbnail)
        case "getLocation":
            try await confirm(zapScopeLabel("location"))
            try await check("location")
            let coordinate = try await location.current()
            try await check("location")
            return .object(["latitude": .number(coordinate.coordinate.latitude),
                            "longitude": .number(coordinate.coordinate.longitude),
                            "accuracy": .number(coordinate.horizontalAccuracy)])
        case "vibrateShort":
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case "requestPayment":
            throw ZapError("ZAP_PAYMENT_UNAVAILABLE")
        default:
            throw ZapError("ZAP_UNSUPPORTED")
        }
        return .null
    }
}

@MainActor
private final class ZapLocation: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var result: CheckedContinuation<CLLocation, any Error>?
    private var timeout: Task<Void, Never>?

    func current() async throws -> CLLocation {
        guard result == nil else { throw ZapError("ZAP_BUSY") }
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
        return try await withCheckedThrowingContinuation { continuation in
            result = continuation
            timeout = Task {
                try? await Task.sleep(for: .seconds(20))
                if !Task.isCancelled { cancel() }
            }
            request()
        }
    }

    private func request() {
        guard result != nil else { return }
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .authorizedAlways, .authorizedWhenInUse: manager.requestLocation()
        default: cancel()
        }
    }

    func cancel() { finish(.failure(ZapError("ZAP_LOCATION_UNAVAILABLE"))) }

    private func finish(_ value: Result<CLLocation, any Error>) {
        let previous = result
        result = nil
        timeout?.cancel()
        timeout = nil
        manager.stopUpdatingLocation()
        previous?.resume(with: value)
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { request() }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        if let latest = locations.last { finish(.success(latest)) } else { cancel() }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) { cancel() }
}
