#if DEBUG
import Foundation

/// アプリの部品の操作（`AppInvokeClient`）のプレビュー応答。UI テストが「何を送ったか」を見られるよう、
/// 送った本文を `PreviewTestControl.shared.invocations` に残す。
/// `action_id` が `modal` のときは、応答でモーダルを出す。`fail` のときは失敗する。
extension PreviewChatClient {
    func invokeApp(appID: String, body: [String: JSONValue]) async throws -> AppInvokeResult {
        PreviewTestControl.shared.invocations.append(Self.summary(appID: appID, body: body))
        if case .string("fail")? = body["action_id"] { throw ZooError.rejected(400, "preview failure") }
        if case .string("modal")? = body["action_id"] {
            PreviewTestControl.shared.surfaces = [AppSurface(
                id: "ffffffff-ffff-4fff-8fff-ffffffffff01", kind: "modal", app_id: appID, name: "確認フォーム", channel_id: Self.channelID,
                document: .object(["components": .array([
                    .object(["type": .number(18), "label": .string("お名前"), "component": .object([
                        "type": .number(4), "custom_id": .string("name"), "placeholder": .string("入力")])]),
                ])]))]
        }
        if case .string("submit")? = body["kind"] { PreviewTestControl.shared.surfaces = [] }
        return AppInvokeResult(event_id: "evt", request_id: "55555555-5555-4555-8555-555555555501")
    }

    func appOptions(appID: String, requestID: String) async throws -> [JSONValue]? {
        [.object(["label": .string("検索結果"), "value": .string("found")])]
    }

    func requestAppEntity(appID: String, kind: String, url: String, messageID: String, channelID: String) async throws {
        PreviewTestControl.shared.invocations.append("entity:\(kind):\(url)")
    }

    func appSurfaces() async throws -> [AppSurface] { PreviewTestControl.shared.surfaces }

    func dismissAppSurface(id: String) async throws { PreviewTestControl.shared.surfaces.removeAll { $0.id == id } }

    /// `kind`・`action_id`・`values` を、キーの順を固定した 1 行にする（UI テストが比べやすいように）。
    static func summary(appID: String, body: [String: JSONValue]) -> String {
        func text(_ value: JSONValue?) -> String {
            guard let value, let data = try? JSONEncoder.sorted.encode(value) else { return "" }
            return String(decoding: data, as: UTF8.self)
        }
        return "\(text(body["kind"])) \(text(body["action_id"])) \(text(body["values"]))"
    }
}

private extension JSONEncoder {
    static var sorted: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }
}
#endif
