import Foundation

/// 在席と通知の一時停止の通信（docs/user-status.md）。本人のプロフィールの取得は `ChatClient.ownStatus()`。
@MainActor
protocol PresenceClient: Sendable {
    /// 自分の在席を延ばし（`POST /api/presence/heartbeat`）、応答の手動の離席と実効の在席を返す。
    /// `remainingSeconds` は無操作 60 分までの残り秒数（1...3600）。`beforeSend` は認証（アクセストークンの更新）を待った後、
    /// 要求を送る直前に呼ぶ。`false` なら送らずに `HeartbeatSkipped` を投げる（待つ間に 90 秒の期限が切れた）。
    func sendHeartbeat(remainingSeconds: Int, beforeSend: @escaping @MainActor @Sendable () -> Bool) async throws -> HeartbeatReply
    /// 表示中の相手の実効の在席（`POST /api/presence/query`、最大 100 人）。存在しない・閲覧できない相手は含まない。
    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence]
    /// 本人の手動の離席（`presence`）や通知の一時停止（`dnd_until`）を保存し（`PATCH /api/users/me/profile`）、保存後の値と版を返す。
    /// `body` の `base_rev` がサーバーの版と違えば保存せず、`ProfileConflict`（サーバーの今の本人のプロフィール）を投げる。
    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile
}

private struct HeartbeatAnswer: Decodable {
    let presence: String?
    let effective_presence: String?
}

private struct PresenceAnswer: Decodable {
    struct Row: Decodable {
        let user_id: String
        let presence: String
    }
    let users: [Row]
}

extension PresenceClient {
    /// 送る直前の確認をしない heartbeat（API のテストなど）。
    func sendHeartbeat(remainingSeconds: Int) async throws -> HeartbeatReply {
        try await sendHeartbeat(remainingSeconds: remainingSeconds, beforeSend: { true })
    }
}

extension NativeChatClient {
    /// 在席の通信は 15 秒で応答がなければ失敗にする（遅い応答で次の送信・照会・保存を長く止めない）。
    /// 期限は認証の待ち（`api.request` のアクセストークンの更新）から応答の受信までをまとめて数える。
    /// トークンの更新そのものは取り消さず、共有したまま続ける（この呼び出しだけが待つのをやめる）。
    private func presenceRequest(_ path: String, method: String, body: [String: JSONValue]) async throws -> Data {
        try await sentPresenceRequest(path, method: method, body: body, beforeSend: { true }).data
    }

    /// `presenceRequest` と同じ要求。認証を待った後に要求を送った時刻（`sent`）も返す。
    /// `beforeSend` は認証を待った後、送る直前に呼び、`false` なら送らずに `HeartbeatSkipped` を投げる。
    private func sentPresenceRequest(_ path: String, method: String, body: [String: JSONValue],
                                     beforeSend: @escaping @MainActor @Sendable () -> Bool) async throws -> (data: Data, sent: Date) {
        let api = self.api
        return try await RequestDeadline.run(.seconds(15)) {
            var request = try await api.request(path, method: method, body: body)
            guard beforeSend() else { throw HeartbeatSkipped() }
            request.timeoutInterval = 15
            let sent = Date()
            let (data, response) = try await api.transport.send(request, timeout: .seconds(15))
            if response.statusCode == 409, let conflict = ProfileConflict.decode(data) { throw conflict }
            try HTTPTransport.check(data, response)
            return (data, sent)
        }
    }
}

extension NativeChatClient {
    func sendHeartbeat(remainingSeconds: Int, beforeSend: @escaping @MainActor @Sendable () -> Bool) async throws -> HeartbeatReply {
        let (data, sent) = try await sentPresenceRequest("api/presence/heartbeat", method: "POST",
                                                         body: ["remaining_seconds": .number(Double(remainingSeconds))],
                                                         beforeSend: beforeSend)
        let answer = try JSONDecoder().decode(HeartbeatAnswer.self, from: data)
        return HeartbeatReply(presence: answer.presence.flatMap { Presence(rawValue: $0) },
                              effectivePresence: answer.effective_presence.flatMap { Presence(rawValue: $0) },
                              sentAt: sent)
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
    func sendHeartbeat(remainingSeconds: Int, beforeSend: @escaping @MainActor @Sendable () -> Bool) async throws -> HeartbeatReply {
        guard beforeSend() else { throw HeartbeatSkipped() }
        previewHeartbeats.append(remainingSeconds)
        let presence: Presence = previewManualAway ? .away : .active
        return await respond("heartbeat", HeartbeatReply(presence: presence, effectivePresence: presence))
    }

    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence] {
        previewPresenceQueries.append(targets)
        let ids = Set(targets.map(\.userID))
        return await respond("presenceQuery", previewPresences.filter { ids.contains($0.key) })
    }

    func updateOwnPresence(_ body: [String: JSONValue]) async throws -> OwnProfile {
        // #1295 より前の版を扱わない旧 API は、未知の項目として base_rev を拒否する。
        if presenceWithoutRev, body["base_rev"] != nil { throw ZooError.rejected(400, "unknown field base_rev") }
        // サーバーと同じく、古い版からの保存は書き込まず、今のプロフィールを返す。
        if !presenceWithoutRev, case .number(let base)? = body["base_rev"], Int64(base) != previewRev {
            throw ProfileConflict(profile: await respond("updateOwnPresence", previewOwnProfile))
        }
        if case .string(let presence)? = body["presence"] { previewManualAway = presence == "away" }
        switch body["dnd_until"] {
        case .string(let raw)?: previewDndUntil = ZooDate.parse(raw)
        case .null?: previewDndUntil = nil
        default: break
        }
        // #1295 の契約では、在席・通知の一時停止の保存でも版を 1 つ進める（`presenceBumpsRev`、既定）。
        // #1295 より前の版を扱わない旧 API は、応答にも版を含めない。
        if presenceBumpsRev, !presenceWithoutRev { previewRev += 1 }
        return await respond("updateOwnPresence", previewOwnProfile)
    }
}
#endif
