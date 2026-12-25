import Foundation
import Testing
@testable import Zoo

@MainActor
@Suite("テーマトピック（チャンネルのカテゴリ）")
struct ThemeTopicsTests {
    private func channel(_ name: String) -> Channel {
        Channel(id: name, channel_name: name, is_private: false, is_dm: false)
    }

    @Test("最も長く一致する接頭辞のフォルダへ、一覧の並びを保って振り分ける")
    func groupsByLongestPrefix() {
        let channels = ["一般", "dev_ios", "dev_infra_k8s", "dev_android", "dev", "dev_infra_db"].map(channel)
        let topics = [ThemeTopic(prefix: "dev_", name: "開発部"), ThemeTopic(prefix: "dev_infra_", name: "基盤")]
        let entries = themeTopicFolders(channels, topics: topics)
        #expect(entries == [
            .channel(channel("一般")),
            .folder(topics[0], [channel("dev_ios"), channel("dev_android")]),
            .folder(topics[1], [channel("dev_infra_k8s"), channel("dev_infra_db")]),
            .channel(channel("dev")),
        ])
    }

    @Test("フォルダの開閉は接続先とユーザーごとに保存する")
    func storesFolderStatePerAccount() throws {
        let suite = "theme-topic-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let state = ThemeTopicFolderState(server: "https://zoo.example/", userID: "USER", defaults: defaults)
        #expect(state.isOpen("dev_"))
        state.setOpen("dev_", false)
        #expect(!state.isOpen("dev_"))
        #expect(!ThemeTopicFolderState(server: "https://zoo.example", userID: "user", defaults: defaults).isOpen("dev_"))
        #expect(ThemeTopicFolderState(server: "https://other.example", userID: "user", defaults: defaults).isOpen("dev_"))
        #expect(ThemeTopicFolderState(server: "https://zoo.example", userID: "other", defaults: defaults).isOpen("dev_"))
        state.setOpen("dev_", true)
        #expect(ThemeTopicFolderState(server: "https://zoo.example", userID: "user", defaults: defaults).isOpen("dev_"))
    }
}
