import Foundation
import Testing
import ZooCore

@Suite("チャンネルと宛先")
struct DirectoryTests {
    private let me = Person(id: "me", user_name: "me", display_name: "自分")
    private let bot = Person(id: "bot", user_name: "bot", display_name: "ボット", is_bot: true, bot_dm_enabled: true)

    @Test("自分との DM は単独で選択し、下書きの宛先からは除く")
    func selfDM() {
        var selection = DirectMessageSelection()
        let people = [me, bot]
        selection.send(action: .toggle(me), people: people, userID: me.id, drafting: false)
        #expect(selection.recipients == ["me"])
        selection.send(action: .toggle(bot), people: people, userID: me.id, drafting: false)
        #expect(selection.recipients == ["bot"])
        selection.send(action: .reconcile, people: people, userID: me.id, drafting: true)
        #expect(selection.recipients.isEmpty)
        #expect(selection.eligibleIDs(people, userID: me.id, drafting: true).isEmpty)
    }

    @Test("グループ DM の上限と名簿から消えた宛先を再確認する")
    func limit() {
        var selection = DirectMessageSelection()
        let people = (0..<10).map { Person(id: String($0), user_name: "user-\($0)", display_name: "名前") }
        for person in people { selection.send(action: .toggle(person), people: people, userID: me.id, drafting: false) }
        #expect(selection.recipients == Set(people.prefix(9).map(\.id)))
        selection.send(action: .reconcile, people: [people[0]], userID: me.id, drafting: false)
        #expect(selection.recipients == ["0"])
    }

    @Test("非公開のアーカイブ済みチャンネルは参加者だけが探せる")
    func archive() {
        let privateChannel = Channel(id: "p", channel_name: "企画", is_private: true, is_dm: false, archive_at: "2026-01-01")
        let list = [privateChannel]
        #expect(DirectoryFilter.browse(list, joined: [], search: "", includeArchived: true).isEmpty)
        #expect(DirectoryFilter.browse(list, joined: ["p"], search: "企", includeArchived: false).isEmpty)
        #expect(DirectoryFilter.browse(list, joined: ["p"], search: "企", includeArchived: true) == list)
    }

    @Test("同期完了後に届いた通知設定の保存応答で、別端末の変更を戻さない")
    @MainActor
    func notifications() async {
        var receiver: ChannelNotifications?
        let store = ChannelNotifications(userID: "me", fetch: { _ in .init(level: .mentions) }, write: { id, level in
            receiver?.receive([.init(user_id: "me", channel_id: id, notification_level: .mute)], transactionIDs: [12])
            return (.init(level: level), "12")
        }, observe: { _ in throw CancellationError() })
        receiver = store
        await store.send(action: .save(.all, channelID: "general"))
        #expect(store.level(for: "general") == .mute)
        store.shutdown()
        receiver = nil
        #expect(store.level(for: "general") == nil)
    }
}
