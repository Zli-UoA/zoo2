import Foundation

/// `POST /api/apps/{id}/invoke` の応答。
public struct AppInvokeResult: Decodable, Sendable, Equatable {
    public let event_id: String?
    public let request_id: String?

    public init(event_id: String?, request_id: String?) {
        self.event_id = event_id
        self.request_id = request_id
    }
}

/// アプリが今のユーザーだけに出す画面（モーダル・一時の返信）。`GET /api/app-surfaces`。
public struct AppSurface: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: String
    public let app_id: String
    public let name: String
    public let channel_id: String?
    public let document: JSONValue

    public init(id: String, kind: String, app_id: String, name: String, channel_id: String?, document: JSONValue) {
        self.id = id
        self.kind = kind
        self.app_id = app_id
        self.name = name
        self.channel_id = channel_id
        self.document = document
    }
}

/// アプリの部品の操作（Web の `ComponentTree` / `AppBlocks`）。呼ぶのは、ユーザーが操作したときだけ。
/// 部品ごとに接続は持たず、この経路で送る（`docs/request-design.md`）。
@MainActor
public protocol ChatComponentClient: Sendable {
    func invokeApp(appID: String, body: [String: JSONValue]) async throws -> AppInvokeResult
    /// ExternalSelect の候補。`requestID` は `kind: "options"` の応答のもの。サーバーが最大 3 秒待つ。`nil` は候補なし。
    func appOptions(appID: String, requestID: String) async throws -> [JSONValue]?
}

@MainActor
public protocol AppInvokeClient: SurfaceClient, ChatComponentClient {
    func requestAppEntity(appID: String, kind: String, url: String, messageID: String, channelID: String) async throws
}

@MainActor
public protocol SurfaceClient: Sendable {
    func appSurfaces() async throws -> [AppSurface]
    func dismissAppSurface(id: String) async throws
}
