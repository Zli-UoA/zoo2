import Foundation

/// 在席と通知の一時停止の通信（docs/user-status.md）。本人のプロフィールの取得は `ChatClient.ownProfile()`。
@MainActor
protocol PresenceClient: Sendable {
    /// 自分の在席を延ばし（`POST /api/presence/heartbeat`）、応答の実効の在席を返す。
    /// `remainingSeconds` は無操作 60 分までの残り秒数（1...3600）。
    func sendHeartbeat(remainingSeconds: Int) async throws -> Presence?
    /// 表示中の相手の実効の在席（`POST /api/presence/query`、最大 100 人）。存在しない・閲覧できない相手は含まない。
    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence]
    /// 本人の手動の離席（`presence`）や通知の一時停止（`dnd_until`）を保存し（`PATCH /api/users/me/profile`）、保存後の値を返す。
    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile
}

private struct HeartbeatAnswer: Decodable {
    let presence: String?
}

private struct PresenceAnswer: Decodable {
    struct Row: Decodable {
        let user_id: String
        let presence: String
    }
    let users: [Row]
}

extension NativeChatClient {
    /// 在席の通信は 15 秒で応答がなければ失敗にする（遅い応答で次の送信・照会を長く止めない）。
    private func presenceRequest(_ path: String, method: String, body: [String: JSONValue]) async throws -> Data {
        var request = try await api.request(path, method: method, body: body)
        request.timeoutInterval = 15
        let (data, response) = try await api.transport.send(request, timeout: .seconds(15))
        try HTTPTransport.check(data, response)
        return data
    }

    func sendHeartbeat(remainingSeconds: Int) async throws -> Presence? {
        let data = try await presenceRequest("api/presence/heartbeat", method: "POST",
                                             body: ["remaining_seconds": .number(Double(remainingSeconds))])
        return try JSONDecoder().decode(HeartbeatAnswer.self, from: data).presence.flatMap { Presence(rawValue: $0) }
    }

    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence] {
        let users: [JSONValue] = targets.map { target in
            var row: [String: JSONValue] = ["user_id": .string(target.userID)]
            if let channelID = target.channelID { row["channel_id"] = .string(channelID) }
            return .object(row)
        }
        let data = try await presenceRequest("api/presence/query", method: "POST", body: ["users": .array(users)])
        var result: [String: Presence] = [:]
        for row in try JSONDecoder().decode(PresenceAnswer.self, from: data).users {
            if let presence = Presence(rawValue: row.presence) { result[row.user_id] = presence }
        }
        return result
    }

    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile {
        let data = try await presenceRequest("api/users/me/profile", method: "PATCH", body: body)
        return try JSONDecoder().decode(OwnProfile.self, from: data)
    }
}

#if DEBUG
extension PreviewChatClient {
    func sendHeartbeat(remainingSeconds: Int) async throws -> Presence? {
        previewHeartbeats.append(remainingSeconds)
        return await respond("heartbeat", previewManualAway ? Presence.away : .active)
    }

    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence] {
        previewPresenceQueries.append(targets)
        let ids = Set(targets.map(\.userID))
        return await respond("presenceQuery", previewPresences.filter { ids.contains($0.key) })
    }

    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile {
        if case .string(let presence)? = body["presence"] { previewManualAway = presence == "away" }
        switch body["dnd_until"] {
        case .string(let raw)?: previewDndUntil = ZooDate.parse(raw)
        case .null?: previewDndUntil = nil
        default: break
        }
        return await respond("updateOwnPresence", previewOwnProfile)
    }

    var previewOwnProfile: OwnProfile {
        OwnProfile(status: previewStatus, presence: previewManualAway ? .away : .active,
                   manualAway: previewManualAway, dndUntil: previewDndUntil)
    }
}
#endif
