import Foundation
import Testing
@testable import Zoo

@MainActor
@Suite("スタンプの利用履歴")
struct RecentEmojiTests {
    @Test("新しい利用を先頭に移し、重複を除き、16件まで永続化する")
    func persistenceAndLimit() throws {
        let suite = "recent-emoji-tests-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let history = RecentEmojiStore(server: "https://example.com/", userID: "USER", defaults: defaults)
        for n in 0..<20 { history.record(":stamp\(n):") }
        history.record(":stamp10:")
        #expect(history.values.count == 16)
        #expect(history.values.first == ":stamp10:")
        #expect(Set(history.values).count == 16)
        #expect(!history.values.contains(":stamp3:"))
        let restored = RecentEmojiStore(server: "https://example.com", userID: "user", defaults: defaults)
        #expect(restored.values == history.values)
        #expect(RecentEmojiStore(server: "https://other.com", userID: "user", defaults: defaults).values.isEmpty)
        #expect(RecentEmojiStore(server: "https://example.com", userID: "other", defaults: defaults).values.isEmpty)
    }

    @Test("履歴を優先し、別名をまとめ、不足分を既定候補で補う")
    func choices() {
        let history = RecentEmojiStore(server: "s", userID: "u", defaults: nil)
        let fallback = ["👍", "❤️", "🎉", "😊", "😢", "👏"]
        #expect(history.choices(fallback: fallback, canonical: { $0 }) == fallback)
        history.record(":hana:")
        history.record(":sakura:")
        history.record("👏")
        #expect(history.choices(fallback: fallback, canonical: { $0 == ":hana:" ? ":sakura:" : $0 }) ==
                ["👏", ":sakura:", "👍", "❤️", "🎉", "😊"])
    }

    @Test("追加できない外部スタンプや不正な値を履歴に入れない")
    func invalidValues() {
        let history = RecentEmojiStore(server: "s", userID: "u", defaults: nil)
        for value in ["", "apub:external:name", String(repeating: "x", count: 257)] { history.record(value) }
        #expect(history.values.isEmpty)
    }

    @Test("チャンネルとスレッドの追加成功を共有し、取り消しでは順序を変えない")
    func sharedHistory() async throws {
        let client = PreviewChatClient()
        let workspace = WorkspaceStore(client: client, user: client.currentUser, recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        await workspace.refresh()
        let channel = try #require(workspace.channels.first { $0.id == PreviewChatClient.channelID })
        let store = workspace.conversation(for: channel)
        store.drafts["root"] = "本文"
        await store.send()
        let root = try #require(store.roots.last)
        await store.toggleReaction(messageID: root.id, emoji: "👍")
        store.drafts[root.id] = "返信"
        await store.send(parentID: root.id)
        let reply = try #require(store.replies(to: root.id).first)
        await store.toggleReaction(messageID: reply.id, emoji: "🎉")
        #expect(workspace.recentEmojis.values == ["🎉", "👍"])
        #expect(store.reactions(for: root.id).contains { $0.emoji == "👍" && $0.isMine })
        await store.toggleReaction(messageID: root.id, emoji: "👍")
        #expect(!store.reactions(for: root.id).contains { $0.emoji == "👍" && $0.isMine })
        #expect(workspace.recentEmojis.values == ["🎉", "👍"])
    }
}

@MainActor
@Suite("よく使う絵文字と検索順")
struct FrequentEmojiTests {
    @Test("使用回数の多い順で、同数なら最近使った方を先にし、1回だけのものは含めない")
    func frequentOrder() {
        let history = RecentEmojiStore(server: "s", userID: "u", defaults: nil)
        for emoji in ["🎉", "👍", "👍", "🔥", "🔥", "😂", "👍"] { history.record(emoji) }
        #expect(history.frequent() == ["👍", "🔥"])
        history.record("🎉")
        #expect(history.frequent() == ["👍", "🎉", "🔥"])
    }

    @Test("回数を永続化し、200件を超えても今回使ったものを残す")
    func usagePersistence() throws {
        let suite = "frequent-emoji-tests-" + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let history = RecentEmojiStore(server: "s", userID: "u", defaults: defaults)
        for n in 0..<RecentEmojiStore.trackedLimit { for _ in 0..<5 { history.record(":e\(n):") } }
        history.record(":new:")
        history.record(":new:")
        #expect(history.usage.count == RecentEmojiStore.trackedLimit)
        #expect(history.usage[":new:"] == 2)
        #expect(RecentEmojiStore(server: "s", userID: "u", defaults: defaults).usage == history.usage)
    }

    @Test("検索は完全一致、前方一致、部分一致、キーワードの順に並べる")
    func searchOrder() {
        let items = [
            ("a", "big smile", [String]()), ("b", "smiley face", []), ("c", "grin", ["smile"]),
            ("d", "smile", []), ("e", "smiles", ["x"]), ("f", "other", []),
        ]
        let result = EmojiSearchRank.filtered(items, query: "smile", names: { [$0.1] }, keywords: { $0.2 })
        #expect(result.map(\.0) == ["d", "e", "b", "a", "c"])
        #expect(EmojiSearchRank.filtered(items, query: "  ", names: { [$0.1] }).count == items.count)
        #expect(EmojiSearchRank.filtered(items, query: "ＳＭＩＬＥ", names: { [$0.1] }).map(\.0).first == "d")
    }
}
