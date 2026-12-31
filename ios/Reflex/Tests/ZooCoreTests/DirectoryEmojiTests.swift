import Foundation
import Testing
import ZooCore

@Suite("スタンプ一覧")
@MainActor
struct DirectoryEmojiTests {
    private final class Client: EmojiCatalogClient {
        let serverURL = "https://ui.test.invalid"
        var tags: [String?] = []
        var shouldFail = false

        func emojiCatalog(ifNoneMatch etag: String?) async throws -> EmojiCatalogResponse? {
            tags.append(etag)
            if shouldFail { throw URLError(.notConnectedToInternet) }
            guard etag != "sample" else { return nil }
            let emoji = WorkspaceEmoji(name: "stamp", url: serverURL + "/sample.png", category: "案内", aliases: ["notice"])
            return EmojiCatalogResponse(emojis: [emoji], etag: "sample")
        }

        func emojiAccounts() async throws -> [EmojiAccount] {
            [EmojiAccount(username: "sakura", display_name: "さくら", avatar_url: serverURL + "/avatar.png")]
        }
    }

    private final class Storage: EmojiCatalogStorage {
        var latest: EmojiCatalogSnapshot?
        func load() -> EmojiCatalogSnapshot? { latest }
        func save(_ snapshot: EmojiCatalogSnapshot) { latest = snapshot }
        func remove() { latest = nil }
    }

    @Test("保存済み一覧の復元と手動更新で同じ ETag を使い、通信失敗後は再試行する")
    func cache() async {
        let client = Client()
        let storage = Storage()
        let catalog = EmojiCatalog(client: client, storage: storage, kitchenImage: { _ in nil })
        await catalog.send(action: .load())
        await catalog.send(action: .load())
        #expect(client.tags.count == 1)
        let restored = EmojiCatalog(client: client, storage: storage, kitchenImage: { _ in nil })
        await restored.send(action: .load())
        #expect(client.tags.count == 1)
        #expect(restored.canonical(":notice:") == ":stamp:")
        client.shouldFail = true
        await restored.send(action: .load(force: true))
        #expect(restored.emojiError != nil)
        #expect(restored.emojis.count == 1)
        client.shouldFail = false
        await restored.send(action: .load())
        #expect(client.tags == [nil, "sample", "sample"])
        #expect(restored.emojiError == nil)
        #expect(restored.emojis.count == 1)
        restored.forgetEmojiCatalog()
        restored.shutdown()
        #expect(storage.latest == nil)
        #expect(restored.emojis.isEmpty)
    }

    @Test("別名でも投稿に含まれる画像を優先し、アカウントのスタンプは別に解決する")
    func resolve() async {
        let catalog = EmojiCatalog(client: Client(), kitchenImage: { _ in nil })
        await catalog.send(action: .load())
        await catalog.send(action: .loadAccounts)
        let url = catalog.presentation(for: ":notice:", embedded: ["stamp": DisplayEmoji(url: "/embedded.png")])?.url
        #expect(url?.absoluteString == "https://ui.test.invalid/embedded.png")
        #expect(catalog.presentation(for: ":@sakura:")?.url.absoluteString == "https://ui.test.invalid/avatar.png")
        #expect(catalog.knownCodes([":@sakura:", ":unknown:", ":stamp:"], embedded: nil) == [":@sakura:", ":stamp:"])
        catalog.shutdown()
        #expect(catalog.emojiAccount(named: "sakura") == nil)
    }
}
