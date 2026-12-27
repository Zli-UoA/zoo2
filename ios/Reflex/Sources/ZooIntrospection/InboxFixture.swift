import Foundation
import ZooCore

extension DirectoryFixture: InboxClient {
    var serverURL: String { "https://ui.test.invalid" }

    func channelNoticeSnapshot() async throws -> [ChannelNotice] {
        guard readStates.contains(where: { $0.channel_id == Self.general }) else { return [] }
        return [ChannelNotice(id: "reply", user_id: "me", actor_id: "sakura", channel_id: Self.general,
                              message_id: Self.reply, notification_type: "reply", created_at: "2026-11-21T12:00:00Z",
                              is_read: readNotices.contains("reply"),
                              display: .init(channel: .init(channel_name: "general"), actor: nil,
                                             message: .init(content: "返信です。資料を確認しました。"), reactions: nil))]
    }

    func observeInbox(receive: @MainActor ([ChannelNotice]?) -> Void) async throws {
        receive(try await channelNoticeSnapshot())
    }

    private var remote: [FederatedNotice] {
        [FederatedNotice(id: "follow", actor_id: "aoi", display_name: "あおい", avatar: nil, kind: "follow_request",
                         activity_id: "request", post_id: nil, content: nil, created_at: "2026-11-20T12:00:00Z",
                         is_read: readNotices.contains("follow"), pending: followAccepted == nil, reaction: nil),
         FederatedNotice(id: "like", actor_id: "aoi", display_name: "あおい", avatar: nil, kind: "like",
                         activity_id: "reaction", post_id: "older", content: "過去の投稿", created_at: "2026-11-18T12:00:00Z",
                         is_read: readNotices.contains("like"), pending: false, reaction: "👍")]
    }

    func federatedNotices(before: String?) async throws -> FederatedNoticePage {
        FederatedNoticePage(items: before == nil ? [remote[0]] : [remote[1]],
                            unread_count: remote.filter { !$0.is_read }.count, next_cursor: before == nil ? "follow" : nil)
    }

    func federatedNotices(ids: [String]) async throws -> [FederatedNotice] { remote.filter { ids.contains($0.id) } }
    func observeHomeUpdates(refresh: @MainActor () async -> Void) async throws { await refresh() }

    func acknowledgeNotices(ids: [String]?) async throws {
        readNotices.formUnion(ids ?? ["reply", "follow", "like"])
    }

    func noticeContext(id: String) async throws -> InboxContext {
        guard id == "reply" else { throw ZooError.invalidResponse }
        return InboxContext(message: .init(content: "返信です。資料を確認しました。"), reactions: [])
    }

    func respondToFollow(actor: String, activity: String, accept: Bool) async throws {
        guard actor == "aoi", activity == "request" else { throw ZooError.invalidResponse }
        followAccepted = accept
    }
}
