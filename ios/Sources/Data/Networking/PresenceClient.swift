import Foundation

/// 在席と通知の一時停止の通信（docs/user-status.md）。本人のプロフィールの取得は `ChatClient.ownStatus()`。
@MainActor
protocol PresenceClient: Sendable {
    /// 自分の在席を延ばし（`POST /api/presence/heartbeat`）、応答の実効の在席を返す。
    /// `remainingSeconds` は無操作 60 分までの残り秒数（1...3600）。
    func sendHeartbeat(remainingSeconds: Int) async throws -> Presence?
    /// 表示中の相手の実効の在席（`POST /api/presence/query`、最大 100 人）。存在しない・閲覧できない相手は含まない。
    func queryPresence(_ targets: [PresenceTarget]) async throws -> [String: Presence]
    /// 本人の手動の離席（`presence`）や通知の一時停止（`dnd_until`）を保存し（`PATCH /api/users/me/profile`）、保存後の値と版を返す。
    /// `body` の `base_rev` がサーバーの版と違えば保存せず、`ProfileConflict`（サーバーの今の本人のプロフィール）を投げる。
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
    /// 在席の通信は 15 秒で応答がなければ失敗にする（遅い応答で次の送信・照会・保存を長く止めない）。
    /// 期限は認証の待ち（`api.request` のアクセストークンの更新）から応答の受信までをまとめて数える。
    /// トークンの更新そのものは取り消さず、共有したまま続ける（この呼び出しだけが待つのをやめる）。
    private func presenceRequest(_ path: String, method: String, body: [String: JSONValue]) async throws -> Data {
        let api = self.api
        return try await RequestDeadline.run(.seconds(15)) {
            var request = try await api.request(path, method: method, body: body)
            request.timeoutInterval = 15
            let (data, response) = try await api.transport.send(request, timeout: .seconds(15))
            if response.statusCode == 409, let conflict = ProfileConflict.decode(data) { throw conflict }
            try HTTPTransport.check(data, response)
            return data
        }
    }
}

/// 呼び出し側の待ちの期限。期限までに終わらなければ `URLError(.timedOut)` を投げ、処理を取り消す。
/// 処理が取り消しに応じなくても（共有のトークン更新を待っているなど）、呼び出し側は期限で戻る。
@MainActor
enum RequestDeadline {
    static func run<T: Sendable>(_ limit: Duration, _ operation: @escaping @MainActor @Sendable () async throws -> T) async throws -> T {
        let race = Race<T>()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                race.continuation = continuation
                race.work = Task { @MainActor in
                    do { race.finish(.success(try await operation())) } catch { race.finish(.failure(error)) }
                }
                race.timer = Task { @MainActor in
                    do { try await Task.sleep(for: limit) } catch { return }
                    race.finish(.failure(URLError(.timedOut)))
                }
            }
        } onCancel: {
            Task { @MainActor in race.finish(.failure(CancellationError())) }
        }
    }

    /// 先に終わった方の結果だけを返す。
    @MainActor
    private final class Race<T: Sendable> {
        var continuation: CheckedContinuation<T, any Error>?
        var work: Task<Void, Never>?
        var timer: Task<Void, Never>?

        func finish(_ result: Result<T, any Error>) {
            guard let continuation else { return }
            self.continuation = nil
            work?.cancel()
            timer?.cancel()
            continuation.resume(with: result)
        }
    }
}

extension NativeChatClient {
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
        // #1295 の時点の API は未知の項目を拒否する。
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
        if presenceWithoutRev {
            // 版を扱わない API（#1295 の時点）: 版を進めず、応答にも版を含めない。
            return await respond("updateOwnPresence", previewOwnProfile)
        }
        previewRev += 1
        return await respond("updateOwnPresence", previewOwnProfile)
    }
}
#endif
