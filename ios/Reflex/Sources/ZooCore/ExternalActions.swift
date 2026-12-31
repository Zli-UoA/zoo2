import Foundation

public struct PushDestination: Equatable, Sendable {
    public let userID: String
    public let channelID: String
    public let messageID: String?
    public init?(payload: [AnyHashable: Any]) {
        guard payload["type"] as? String != "push_test",
              let user = payload["user_id"] as? String, UUID(uuidString: user) != nil,
              let channel = payload["channel_id"] as? String, UUID(uuidString: channel) != nil else { return nil }
        let message = payload["message_id"] as? String
        if let value = payload["message_id"], !(value is NSNull) {
            guard let message, UUID(uuidString: message) != nil else { return nil }
        }
        userID = user; channelID = channel; messageID = message
    }
}

public enum PushNotice: Equatable, Sendable {
    case message(PushDestination)
    case test(userID: String, id: UUID)

    public init?(payload: [AnyHashable: Any]) {
        if payload["type"] as? String == "push_test" {
            guard let user = payload["user_id"] as? String, UUID(uuidString: user) != nil,
                  let id = payload["test_id"] as? String, let testID = UUID(uuidString: id) else { return nil }
            self = .test(userID: user, id: testID)
        } else {
            guard let destination = PushDestination(payload: payload) else { return nil }
            self = .message(destination)
        }
    }

    public var userID: String {
        switch self {
        case .message(let destination): destination.userID
        case .test(let userID, _): userID
        }
    }
}

@MainActor
public final class PushDelivery {
    private var pending: (id: UUID, target: PushDestination, task: Task<Bool, Never>)?

    public init() {}

    public func cancel() {
        pending?.task.cancel()
        pending = nil
    }

    /// 他アカウント宛ては破棄し、認可や読み込みが終わらなかったものだけ次の復帰に残す。
    public func consume(_ target: PushDestination, userID: String,
                        open: @escaping @MainActor (PushDestination) async -> Bool) async -> Bool {
        guard target.userID.lowercased() == userID.lowercased() else { return true }
        let delivery: (id: UUID, target: PushDestination, task: Task<Bool, Never>)
        if let current = pending, current.target == target {
            delivery = current
        } else {
            cancel()
            delivery = (UUID(), target, Task { !Task.isCancelled ? await open(target) : false })
            pending = delivery
        }
        let opened = await delivery.task.value
        if pending?.id == delivery.id { pending = nil }
        return opened && !delivery.task.isCancelled
    }
}

@MainActor
public final class WatchControls {
    private var performing = false

    public init() {}

    public nonisolated static func title(for kind: String) -> String {
        switch kind {
        case "dm": "ダイレクトメッセージ"
        case "mention": "メンション"
        case "reply": "返信"
        case "channel_message": "チャンネルのメッセージ"
        case "keyword": "キーワード通知"
        case "reaction", "like": "リアクション"
        case "missed_call": "不在着信"
        case "follow_request": "フォロー申請"
        case "follow_accepted": "フォローが承認されました"
        case "repost": "リポスト"
        default: "通知"
        }
    }

    public func perform(requestSession: UUID?, requestCall: UUID?, session: UUID?, call: UUID?,
                        operation: @MainActor () async throws -> Void) async -> String? {
        guard let session, let call, requestSession == session, requestCall == call else {
            return "通話の状態が変わりました。再読み込みしてください。"
        }
        guard !performing else { return "前の操作を処理中です。" }
        performing = true
        defer { performing = false }
        do {
            try await operation()
            return nil
        } catch {
            return "操作できませんでした。iPhoneで通話の状態を確認してください。"
        }
    }
}
