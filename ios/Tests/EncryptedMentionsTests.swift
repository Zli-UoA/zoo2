import Testing
@testable import Zoo

struct EncryptedMentionsTests {
    private let users = ["alice": "id-a", "bob.smith": "id-b", "carol": "id-c"]
    private func extract(_ text: String) -> EncryptedMentions { EncryptedMentions.extract(from: text) { users[$0] } }

    @Test func ユーザー名とchannelとhereを本文から取り出す() {
        let result = extract("@alice @channel お疲れさま、@here も見てください (@bob.smith)")
        #expect(result.userIds == ["id-a", "id-b"])
        #expect(result.channel && result.here && result.warmUserIds.isEmpty)
    }

    @Test func 装飾された温かいメンションの宛先を保つ() {
        #expect(extract("**@@alice** ~~@@bob.smith~~ <b>@@carol</b> **@@here**") == extract("@@alice @@bob.smith @@carol"))
        #expect(extract("https://example.org/~~@@alice HTTP://a.co/(@@bob.smith) ~~@@carol~~") == extract("@@carol"))
        #expect(extract("[資料](https://example.org/a(b))~~@@alice~~ https://example.org/(b[c])~~@@carol~~") == extract("@@alice"))
        let dot = EncryptedMentions.extract(from: "@@.") { $0 == "." ? "dot" : nil }
        #expect(dot.warmUserIds == ["dot"])
    }

    @Test func 通常と温かい宛先を区別し同じ人と一斉通知では通常を優先する() {
        let result = extract("（@@alice、@@bob.smith @carol @bob.smith @@carol @@unknown")
        #expect(result.userIds == ["id-a", "id-b", "id-c"])
        #expect(result.warmUserIds == ["id-a"])
        #expect(extract("@here @@alice").warmUserIds.isEmpty)
        #expect(extract("@@alice @CHANNEL").warmUserIds.isEmpty)
    }

    @Test func 末尾の句読点は外して引き重複と知らない名前は無視する() {
        #expect(extract("@alice, @alice. @unknown!").userIds == ["id-a"])
        #expect(extract("@bob.smith。").userIds == ["id-b"])
    }

    @Test func 語の途中の亜やメールアドレスはメンションにしない() {
        #expect(extract("mail me at alice@carol or foo@alice").userIds == [])
        #expect(extract("@CHANNEL").channel)
        #expect(extract("メンションなし") == EncryptedMentions())
        #expect(extract("@@alice１ @@here @@Channel. @@@alice @@alice@other") == EncryptedMentions())
    }

    @Test func 件数は200件までにする() {
        var many: [String: String] = [:]
        for index in 0..<250 { many["u\(index)"] = "id-\(String(format: "%03d", index))" }
        let text = (0..<250).map { "@@u\($0)" }.joined(separator: " ")
        let result = EncryptedMentions.extract(from: text) { many[$0] }
        #expect(result.userIds.count == 200)
        #expect(result.warmUserIds == result.userIds)
    }
}
