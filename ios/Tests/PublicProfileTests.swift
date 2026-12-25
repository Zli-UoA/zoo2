import Foundation
import Testing
@testable import Zoo

@MainActor
@Suite("公開プロフィール")
struct PublicProfileTests {
    @Test("リモートプロフィールの表示名と自己紹介で同じプロキシ画像を使う")
    func remoteProfile() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let actor = "https://social.example/users/123"
        let imageID = String(repeating: "a", count: 64)
        harness.stub { request in
            let url = try #require(request.url)
            #expect(url.path == "/api/activitypub/accounts")
            #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems == [URLQueryItem(name: "actor", value: actor)])
            let body: [String: Any] = [
                "id": actor, "user_name": "alice", "display_name": "Alice :cat:", "summary": ":cat: @bob", "remote": true,
                "avatar": ["image_id": imageID, "url": "https://cdn.example/avatar.png"],
                "emojis": [["name": ":cat:", "image_id": imageID, "url": "https://cdn.example/cat.png"]],
            ]
            return (200, [:], try JSONSerialization.data(withJSONObject: body))
        }
        let account = try await harness.client.homeAccount(actor: actor)
        #expect(account.avatar?.proxyURL(server: "https://zoo.example")?.absoluteString ==
                "https://zoo.example/api/activitypub/emoji-images/" + imageID)
        #expect(HomeAvatar(image_id: "invalid").proxyURL(server: "https://zoo.example") == nil)
        #expect(account.display_name == "Alice :cat:")
        #expect(account.summary == ":cat: @bob")
        // 自己紹介のホスト省略のメンションは、投稿者のサーバーで解決する。
        #expect(account.remoteHost == "social.example")
        #expect(account.emojis?.first?.path == "/api/activitypub/emoji-images/" + imageID)
    }

    @Test("公開名の取得と更新はサーバーが保存した値を返す")
    func loadAndSave() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { request in
            #expect(request.url?.path == "/api/activitypub/profile")
            if request.httpMethod == "GET" {
                return (200, [:], Data(#"{"display_name":"","default_display_name":"動物園","summary":""}"#.utf8))
            }
            #expect(request.httpMethod == "PUT")
            let fields = try JSONDecoder().decode([String: String].self, from: StubProtocol.body(request))
            #expect(fields == ["display_name": " 花 ", "summary": "こんにちは🌸"])
            return (200, [:], Data(#"{"display_name":"花","default_display_name":"動物園","summary":"応答側で整えた自己紹介🌸"}"#.utf8))
        }
        #expect(try await harness.client.publicProfile().name == "動物園")
        let updated = try await harness.client.updatePublicProfile(name: " 花 ", summary: "こんにちは🌸")
        #expect(updated.name == "花")
        #expect(updated.summary == "応答側で整えた自己紹介🌸")
        #expect(harness.client.accountProfileURL?.absoluteString == "https://id.test.invalid/settings/profile")
    }

    @Test("表示名と自己紹介の上限をサーバーと同じUnicodeスカラー数で判定する")
    func profileLimits() {
        var draft = PublicProfile(display_name: String(repeating: "👩‍💻", count: 33) + "a", default_display_name: "自分",
                                  summary: String(repeating: "👩‍💻", count: 333) + "a")
        #expect(draft.canSave)
        draft.display_name += "b"
        #expect(!draft.canSave)
        draft.display_name = "👩‍💻"
        draft.summary += "b"
        #expect(!draft.canSave)
    }
}
