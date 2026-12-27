import Foundation
import Testing
import ZooCore

@Suite("受信箱の通知集約")
struct InboxTests {
    @Test("同じ投稿の反応と連合通知をまとめ、未読の対象を維持する")
    func groupedReaction() throws {
        let notices = ["a", "b"].map {
            ChannelNotice(id: $0, user_id: "me", actor_id: $0, channel_id: "general", message_id: "post",
                          notification_type: "reaction", created_at: "2026-11-20T12:00:00Z", is_read: false, display: nil)
        }
        let mirror = FederatedNotice(id: "remote", actor_id: "local:a", display_name: "あおい", avatar: nil,
                                     kind: "like", activity_id: "id", post_id: "post", content: nil,
                                     created_at: "2026-11-20T12:00:00Z", is_read: false, pending: false, reaction: "👍")
        let feed = InboxFeed(channels: notices, federated: [mirror], federatedUnread: 1, more: false,
                             acknowledged: [], server: "https://ui.test.invalid")
        #expect(feed.entries.count == 1)
        #expect(feed.unreadCount == 2)
        #expect(feed.unreadByMessage["general"]?["post"] == ["a", "b", "remote"])
    }
}
