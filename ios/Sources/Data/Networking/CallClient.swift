import Foundation

@MainActor
protocol CallClient {
    func activeCalls() async throws -> [ActiveCallSummary]
    func observeCall(channelID: String, sessionID: String, receive: @MainActor (CallEvent) async throws -> Void) async throws
    func callCommand(channelID: String, action: String, body: [String: JSONValue]) async throws
    func observeCallInvitations(receive: @MainActor ([CallInvitation]) -> Void) async throws
    func answerCallInvitation(id: String, accept: Bool) async throws
    func isCallInvitationPending(id: String) async throws -> Bool
    func inviteToCall(channelID: String, userIDs: [String]) async throws -> [CreatedCallInvitation]
    func cancelCallInvitation(id: String) async throws
}

/// 呼び出しの行に通話方式はないため、新しい着信ごとに一度だけ確認する。
@MainActor
protocol CallInvitationModeChecking {
    func isSFURoom(channelID: String) async throws -> Bool
}

extension NativeChatClient: CallInvitationModeChecking {
    func isSFURoom(channelID: String) async throws -> Bool {
        guard UUID(uuidString: channelID) != nil else { throw ZooError.invalidResponse }
        struct Status: Decodable, Sendable { let mode: String? }
        // 認証待ちの間に着信側の期限を過ぎたら、確認用のリクエストは送らない。
        let request = try await api.request("api/channels/\(channelID)/call")
        try Task.checkCancellation()
        let (data, response) = try await api.transport.send(request, timeout: .seconds(2))
        try HTTPTransport.check(data, response)
        let status = try JSONDecoder().decode(Status.self, from: data)
        return status.mode == "sfu"
    }

    func activeCalls() async throws -> [ActiveCallSummary] {
        try await api.get("api/calls/active")
    }

    func isCallInvitationPending(id: String) async throws -> Bool {
        guard UUID(uuidString: id) != nil else { throw ZooError.invalidResponse }
        struct Response: Decodable { let pending: Bool }
        let data = try await api.data("api/call-invites/\(id)")
        return try JSONDecoder().decode(Response.self, from: data).pending
    }

    func observeCall(channelID: String, sessionID: String, receive: @MainActor (CallEvent) async throws -> Void) async throws {
        guard UUID(uuidString: channelID) != nil, UUID(uuidString: sessionID) != nil else { throw ZooError.invalidResponse }
        // 映像を送受信できるなら申告する（docs/calls.md「対応の申告とネゴシエーション」）。CallStore も同じ値で送受信する。
        var query = ["session_id": sessionID]
        if CallSdpPacking.isAvailable { query["video"] = "1" }
        var request = try await api.request("api/channels/\(channelID)/call/stream", query: query)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await api.transport.session.bytes(for: request)
        guard let response = response as? HTTPURLResponse else { throw ZooError.invalidResponse }
        if response.statusCode == 409 {
            // 着信の確認後に通話方式が変わる場合もある。ほかの 409 とは区別する。
            var body = Data()
            for try await byte in bytes.prefix(4096) { body.append(byte) }
            let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
            if json?["code"] as? String == "CALL_SFU_UNSUPPORTED" {
                throw ZooError.rejected(409, CallInvitation.unsupportedRoomMessage)
            }
            try HTTPTransport.check(body, response)
        }
        try HTTPTransport.check(Data(), response)
        guard response.mimeType == "text/event-stream" else { throw ZooError.invalidResponse }
        var parser = CallEventParser()
        // AsyncBytes.lines は空行を省略するため、SSE のイベント境界をバイト列から保つ。
        var line: [UInt8] = []
        var previousWasCR = false
        for try await byte in bytes {
            try Task.checkCancellation()
            if previousWasCR && byte == 10 { previousWasCR = false; continue }
            previousWasCR = byte == 13
            if byte == 10 || byte == 13 {
                guard let text = String(bytes: line, encoding: .utf8) else { throw ZooError.invalidResponse }
                line.removeAll(keepingCapacity: true)
                if let event = try parser.feed(text) { try await receive(event) }
            } else {
                guard line.count < 65_536 else { throw ZooError.invalidResponse }
                line.append(byte)
            }
        }
        throw URLError(.networkConnectionLost)
    }

    func callCommand(channelID: String, action: String, body: [String: JSONValue]) async throws {
        guard UUID(uuidString: channelID) != nil, ["signal", "state", "heartbeat", "leave"].contains(action) else {
            throw ZooError.invalidResponse
        }
        let request = try await api.request("api/channels/\(channelID)/call/\(action)", method: "POST", body: body)
        // 通話presenceの30秒の期限内にheartbeatの再試行を終えられるようにする。
        let (data, response) = try await api.transport.send(request, timeout: .seconds(4))
        try HTTPTransport.check(data, response)
    }

    func observeCallInvitations(receive: @MainActor ([CallInvitation]) -> Void) async throws {
        try await ShapeStream(api: api).observe("api/shapes/call_invites", query: [:], as: CallInvitation.self) {
            if let values = $0 { receive(values) }
        }
    }

    func answerCallInvitation(id: String, accept: Bool) async throws {
        guard UUID(uuidString: id) != nil else { throw ZooError.invalidResponse }
        _ = try await api.data("api/call-invites/\(id)/\(accept ? "accept" : "decline")", method: "POST")
    }

    func inviteToCall(channelID: String, userIDs: [String]) async throws -> [CreatedCallInvitation] {
        guard UUID(uuidString: channelID) != nil, !userIDs.isEmpty, userIDs.count <= 5 else {
            throw ZooError.invalidResponse
        }
        struct Response: Decodable { let invites: [CreatedCallInvitation] }
        let data = try await api.data("api/channels/\(channelID)/call/invites", method: "POST",
                                      body: ["user_ids": .array(userIDs.map(JSONValue.string))])
        return try JSONDecoder().decode(Response.self, from: data).invites
    }

    func cancelCallInvitation(id: String) async throws {
        guard UUID(uuidString: id) != nil else { throw ZooError.invalidResponse }
        do { _ = try await api.data("api/call-invites/\(id)/cancel", method: "POST") }
        catch ZooError.rejected(let status, _) where status == 404 || status == 409 { }
    }
}

/// 通話の接続時間を `POST /api/telemetry` へ送る。
/// 認証不要のエンドポイントなので Authorization は付けない（送信元のユーザーを特定する値を送らない）。
/// 通話の処理は待たせず、送信の失敗は無視する。
enum CallConnectTelemetry {
    static func send(_ report: CallConnectReport, settings: ConnectionSettings, transport: HTTPTransport) {
        guard let base = try? ConnectionSettings.secureURL(settings.server),
              let body = try? report.telemetryBody() else { return }
        var request = URLRequest(url: base.appendingPathComponent("api/telemetry"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        Task.detached { _ = try? await transport.send(request, timeout: .seconds(10)) }
    }
}
