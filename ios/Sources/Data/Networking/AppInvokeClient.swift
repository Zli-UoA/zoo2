import Foundation
import ZooCore

typealias AppInvokeClient = ZooCore.AppInvokeClient
typealias AppSurface = ZooCore.AppSurface
typealias AppInvokeResult = ZooCore.AppInvokeResult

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
