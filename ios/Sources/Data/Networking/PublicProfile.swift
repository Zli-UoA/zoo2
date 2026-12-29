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

    func updateStatus(_ status: UserStatus, baseRev: Int64?) async throws -> OwnProfile {
        // 応答は保存後の本人のプロフィール（封筒なし）。他人のプロフィールは取り直さない。
        let request = try await api.request("api/users/me/profile", method: "PATCH", body: status.requestBody(baseRev: baseRev))
        let (data, response) = try await api.transport.send(request)
        if response.statusCode == 409, let conflict = ProfileConflict.decode(data) { throw conflict }
        try HTTPTransport.check(data, response)
        return try JSONDecoder().decode(OwnProfile.self, from: data)
    }

    func ownStatus() async throws -> OwnProfile {
        try await api.get("api/users/me/profile")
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
