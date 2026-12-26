#if DEBUG
import Foundation

/// 撮影・UI テスト用のホームの固定データ。時刻は相対表示なので、今を基準にして撮影日が変わっても同じ表示にする。
extension PreviewChatClient {
    static let homeRemoteActor = "https://example.invalid/users/hana"

    func remoteAccount(actor: String) async throws -> RemoteAccount {
        RemoteAccount(id: actor, user_name: "hana", display_name: "はな", summary: "友達の @alice と一緒に活動しています。", emojis: [])
    }

    func homeTimeline(_ timeline: HomeTimelineKind, before: String?) async throws -> [HomePost] {
        guard before == nil else { return [] }
        return Self.homePosts(timeline, userID: currentUser.id)
    }

    func homeEntries(_ ids: [String], timeline: HomeTimelineKind) async throws -> [HomePost] {
        let wanted = Set(ids)
        return Self.homePosts(timeline, userID: currentUser.id).filter { wanted.contains($0.entryID) }
    }

    private static func ago(_ seconds: TimeInterval) -> String { Date(timeIntervalSinceNow: -seconds).ISO8601Format() }

    static func homePosts(_ timeline: HomeTimelineKind, userID: String) -> [HomePost] {
        var welcome = HomePost(id: "a1000000-0000-4000-8000-000000000001", user_id: "44444444-4444-4444-8444-444444444444",
                               user_name: "sakura", display_name: "さくら",
                               content: "iOS 版にもホームが来ました！ **太字** や :smile: も表示できます。", created_at: ago(120))
        welcome.visibility = "public"
        welcome.apub = true
        welcome.replies = 2
        welcome.reposts = 1
        welcome.likes = 3
        welcome.reactions = [
            HomeReaction(reaction: "👍", count: 2, selected: true),
            HomeReaction(reaction: "🎉", count: 1),
        ]

        var remote = HomePost(id: "a1000000-0000-4000-8000-000000000002", user_id: homeRemoteActor,
                              user_name: "hana", display_name: "はな",
                              content: "連合先からのこんにちは。ホームのタイムラインに流れています。", created_at: ago(900))
        remote.remote = true
        remote.visibility = "public"
        remote.entry_id = "repost:a1000000-0000-4000-8000-000000000002:\(userID)"
        remote.reposted_by = "あなた"
        remote.reposted = true
        remote.reposts = 4
        remote.likes = 1
        remote.url = "https://example.invalid/notes/1"

        var reply = HomePost(id: "a1000000-0000-4000-8000-000000000003", user_id: userID,
                             user_name: "you", display_name: "あなた",
                             content: "ありがとう！さっそく使っています。", created_at: ago(3_600))
        reply.visibility = "local"
        reply.parent_id = welcome.id
        reply.parent = HomeParentPost(id: welcome.id, user_name: "sakura", display_name: "さくら",
                                      content: "iOS 版にもホームが来ました！")

        var quoted = HomePost(id: "a1000000-0000-4000-8000-000000000004", user_id: "44444444-4444-4444-8444-444444444444",
                              user_name: "sakura", display_name: "さくら",
                              content: "この投稿もどうぞ。", created_at: ago(7_200))
        quoted.visibility = "unlisted"
        quoted.quote = HomeQuote(uri: "https://example.invalid/notes/2", local: false,
                                 post: HomeQuotedPost(id: "q1", remote: true, content: "引用された連合の投稿です。",
                                                      user_name: "hana", display_name: "はな", created_at: ago(86_400)))
        quoted.channel_id = PreviewChatClient.channelID
        quoted.channel_name = "general"

        switch timeline {
        case .home: return [welcome, remote, reply, quoted]
        case .local: return [welcome, reply, quoted]
        case .social: return [remote]
        }
    }
}
#endif
