import Foundation

/// `POST /api/apps/{id}/invoke` の応答。
struct AppInvokeResult: Decodable, Sendable, Equatable {
    let event_id: String?
    let request_id: String?
}

/// アプリが今のユーザーだけに出す画面（モーダル・一時の返信）。`GET /api/app-surfaces`。
struct AppSurface: Decodable, Sendable, Identifiable, Equatable {
    let id: String
    let kind: String
    let app_id: String
    let name: String
    let channel_id: String?
    let document: JSONValue
}

/// アプリの部品の操作（Web の `ComponentTree` / `AppBlocks`）。呼ぶのは、ユーザーが操作したときだけ。
/// 部品ごとに接続は持たず、この経路で送る（`docs/request-design.md`）。
@MainActor
protocol AppInvokeClient: Sendable {
    func invokeApp(appID: String, body: [String: JSONValue]) async throws -> AppInvokeResult
    /// ExternalSelect の候補。`requestID` は `kind: "options"` の応答のもの。サーバーが最大 3 秒待つ。`nil` は候補なし。
    func appOptions(appID: String, requestID: String) async throws -> [JSONValue]?
    func requestAppEntity(appID: String, kind: String, url: String, messageID: String, channelID: String) async throws
    func appSurfaces() async throws -> [AppSurface]
    func dismissAppSurface(id: String) async throws
}

extension NativeChatClient {
    func invokeApp(appID: String, body: [String: JSONValue]) async throws -> AppInvokeResult {
        let data = try await api.data("api/apps/\(try appSegment(appID))/invoke", method: "POST", body: body)
        return try JSONDecoder().decode(AppInvokeResult.self, from: data)
    }

    func appOptions(appID: String, requestID: String) async throws -> [JSONValue]? {
        struct Options: Decodable, Sendable { let options: [JSONValue]? }
        let result: Options = try await api.get("api/apps/\(try appSegment(appID))/options/\(try appSegment(requestID))")
        return result.options
    }

    func requestAppEntity(appID: String, kind: String, url: String, messageID: String, channelID: String) async throws {
        _ = try await api.data("api/apps/\(try appSegment(appID))/entities/requests", method: "POST", body: [
            "kind": .string(kind), "url": .string(url), "message_id": .string(messageID), "channel_id": .string(channelID)
        ])
    }

    func appSurfaces() async throws -> [AppSurface] {
        try await api.get("api/app-surfaces")
    }

    func dismissAppSurface(id: String) async throws {
        _ = try await api.data("api/app-surfaces/\(try appSegment(id))", method: "DELETE")
    }

    /// アプリや要求の ID は、パスの 1 区切りとして安全な文字だけを通す（`/` や `..` を入れさせない）。
    private func appSegment(_ id: String) throws -> String {
        guard !id.isEmpty, id.utf8.count <= 100, id != ".", id != "..",
              id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 46, 95, 126].contains($0) })
        else { throw ZooError.invalidResponse }
        return id
    }
}
