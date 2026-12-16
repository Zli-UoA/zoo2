import Foundation
import Testing
@testable import Zoo

@Suite("Person の avatar_url", .timeLimit(.minutes(1)))
struct PersonAvatarTests {
    private func person(_ avatar: String?) throws -> Person {
        let value = avatar.map { "\"\($0)\"" } ?? "null"
        let json = #"{"id":"u","user_name":"zoobot","display_name":"Zoo Bot","is_bot":true,"avatar_url":"# + value + "}"
        return try JSONDecoder().decode(Person.self, from: Data(json.utf8))
    }

    @Test("標準 App の同梱アイコン（相対パス）は接続先のサーバーを補って読み込める")
    func resolvesBundledIcon() throws {
        let bot = try person("/icons/icon-192.png")
        #expect(bot.avatarURL == nil)
        let resolved = bot.resolved(relativeTo: "https://zoo.example.com/")
        #expect(resolved.avatarURL?.absoluteString == "https://zoo.example.com/icons/icon-192.png")
    }

    @Test("外部の https の画像・未設定・// 形式は変えない")
    func leavesOthers() throws {
        let external = try person("https://avatars.example/a.png")
        #expect(external.resolved(relativeTo: "https://zoo.example.com").avatar_url == "https://avatars.example/a.png")
        #expect(try person(nil).resolved(relativeTo: "https://zoo.example.com").avatar_url == nil)
        #expect(try person("//evil.example/a.png").resolved(relativeTo: "https://zoo.example.com").avatar_url == "//evil.example/a.png")
    }
}
