#if DEBUG
import Foundation

/// 撮影・UI テスト用のホームの固定データ。時刻は相対表示なので、今を基準にして撮影日が変わっても同じ表示にする。
extension PreviewChatClient {
    static let homeRemoteActor = "https://example.invalid/users/hana"

    func homeTimeline(_ timeline: HomeTimelineKind, author: String?, before: String?) async throws -> [HomePost] {
        guard before == nil else { return [] }
        let posts = Self.homePosts(author == nil ? timeline : .home, userID: currentUser.id)
        guard let author else { return posts }
        return posts.filter { $0.user_id == author }.map { post in
            var post = post
            post.entry_id = nil
            post.reposted_by = nil
            return post
        }
    }

    func homeEntries(_ ids: [String], timeline: HomeTimelineKind, author: String?) async throws -> [HomePost] {
        let wanted = Set(ids)
        return Self.homePosts(timeline, userID: currentUser.id).filter { wanted.contains($0.entryID) }
    }

    /// 開いた投稿を含むスレッド。返信から開いても、返信先までさかのぼり、根から深さ順に並べる（`homeThread` の契約と同じ）。
    func homeThread(_ id: String) async throws -> [HomePost] {
        let posts = Self.homePosts(.home, userID: currentUser.id)
        let byID = Dictionary(posts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        guard var root = byID[id] else { throw ZooError.rejected(404, "") }
        while let parent = root.parent_id.flatMap({ byID[$0] }) { root = parent }
        var thread: [HomePost] = []
        var seen = Set<String>()
        // リノートの行は同じ投稿を指すので、1 回だけ並べる。
        func append(_ post: HomePost, depth: Int) {
            guard seen.insert(post.id).inserted else { return }
            var post = post
            post.entry_id = nil
            post.reposted_by = nil
            post.tree_depth = depth
            thread.append(post)
            for reply in posts where reply.parent_id == post.id { append(reply, depth: depth + 1) }
        }
        append(root, depth: 0)
        return thread
    }

    func createHomePost(_ draft: HomeDraft) async throws {}
    func editHomePost(id: String, content: String) async throws {}
    func deleteHomePost(id: String) async throws {}
    func setHomeReaction(postID: String, reaction: String, emojiID: String?, remove: Bool) async throws {}
    func setHomeRepost(postID: String, remove: Bool) async throws {}
    func homeFederationEnabled() async throws -> Bool { true }
    func setHomeFollow(actor: String, remove: Bool) async throws {}

    func searchHomeAccounts(_ query: String) async throws -> [HomeAccount] {
        [HomeAccount(id: Self.homeRemoteActor, user_name: "hana@example.invalid", display_name: "はな", remote: true)]
    }

    func homeAccount(actor: String) async throws -> HomeAccount {
        if actor == Self.homeRemoteActor {
            var account = HomeAccount(id: actor, user_name: "hana@example.invalid", display_name: "はな", remote: true)
            account.summary = "友達の @alice と一緒に活動しています。"
            account.following = true
            return account
        }
        return HomeAccount(id: actor, user_name: "sakura", display_name: "さくら", remote: false)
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
