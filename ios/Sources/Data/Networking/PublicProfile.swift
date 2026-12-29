import Foundation

struct PublicProfile: Codable, Equatable, Sendable {
    var display_name: String
    let default_display_name: String
    var summary: String

    var name: String { display_name.isEmpty ? default_display_name : display_name }

    var canSave: Bool {
        let name = display_name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.unicodeScalars.count <= 100 && !name.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && summary.unicodeScalars.count <= 1000 && !summary.contains("\0")
    }
}

extension NativeChatClient {
    var accountProfileURL: URL? {
        guard let issuer = try? ConnectionSettings.secureURL(api.settings.issuer) else { return nil }
        return URL(string: "/settings/profile", relativeTo: issuer)?.absoluteURL
    }

    func publicProfile() async throws -> PublicProfile {
        try await api.get("api/activitypub/profile")
    }

    func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile {
        let data = try await api.data("api/activitypub/profile", method: "PUT",
                                      body: ["display_name": .string(name), "summary": .string(summary)])
        return try JSONDecoder().decode(PublicProfile.self, from: data)
    }

    /// 保存の応答は 15 秒まで待ち、過ぎたら `URLError(.timedOut)` で失敗にする（編集画面は入力を残して再保存できる）。
    /// 期限は認証の待ち（`api.request` のアクセストークンの更新）から応答の受信までをまとめて数える。
    /// 期限で諦めた保存が後から届いていても、次の保存は同じ `base_rev` を送るので、上書きせずに 409 になる。
    func updateStatus(_ status: UserStatus, baseRev: Int64?) async throws -> OwnProfile {
        let api = self.api
        let body = status.requestBody(baseRev: baseRev)
        // 応答は保存後の本人のプロフィール（封筒なし）。他人のプロフィールは取り直さない。
        let data = try await RequestDeadline.run(NativeChatClient.statusSaveTimeout) {
            var request = try await api.request("api/users/me/profile", method: "PATCH", body: body)
            request.timeoutInterval = 15
            let (data, response) = try await api.transport.send(request, timeout: NativeChatClient.statusSaveTimeout)
            if response.statusCode == 409, let conflict = ProfileConflict.decode(data) { throw conflict }
            try HTTPTransport.check(data, response)
            return data
        }
        return try JSONDecoder().decode(OwnProfile.self, from: data)
    }

    static let statusSaveTimeout: Duration = .seconds(15)

    func ownStatus() async throws -> OwnProfile {
        try await api.get("api/users/me/profile")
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

#if DEBUG
extension PreviewChatClient {
    var accountProfileURL: URL? { URL(string: "https://account.test.invalid/settings/profile") }

    func publicProfile() async throws -> PublicProfile { previewProfile }

    func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile {
        previewProfile.display_name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        previewProfile.summary = summary
        return previewProfile
    }

    func updateStatus(_ status: UserStatus, baseRev: Int64?) async throws -> OwnProfile {
        if let expiresAt = status.expiresAt, expiresAt <= .now { throw ZooError.rejected(400, "Status expiry must be in the future") }
        if presenceWithoutRev, baseRev != nil { throw ZooError.rejected(400, "unknown field base_rev") }
        // サーバーと同じく、古い版からの保存は書き込まず、今のプロフィールを返す。
        if !presenceWithoutRev, let baseRev, baseRev != previewRev { throw ProfileConflict(profile: previewOwnProfile) }
        previewStatus = status
        return previewOwnProfile
    }

    func ownStatus() async throws -> OwnProfile {
        let profile = await respond("ownStatus", previewOwnProfile)
        if failingKinds.contains("ownStatus") { throw ZooError.rejected(503, "") }
        return profile
    }
}
#endif
