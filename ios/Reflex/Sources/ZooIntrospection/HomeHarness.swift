import Foundation
import ZooCore

@MainActor
final class HomeHarness {
    private struct Post: HomeTimelineEntry, Encodable {
        let entryID: String
        let author: String
        let content: String
    }

    private struct Selection: Decodable { let timeline: HomeTimelineKind }
    private struct State: Encodable {
        let timeline: HomeTimelineKind
        let posts: [Post]
        let postCount: Int
        let hasMore: Bool
        let newPostCount: Int
        let error: Bool
    }

    private static func posts(_ timeline: HomeTimelineKind) -> [Post] {
        let local = Post(entryID: "welcome", author: "さくら", content: "ホームへようこそ。")
        let remote = Post(entryID: "repost:hello:me", author: "はな", content: "連合先からの投稿です。")
        switch timeline {
        case .home: return [local, remote]
        case .local:
            return [local] + (1...HomeStore<Post>.pageSize).map {
                Post(entryID: "local-\($0)", author: "さくら", content: "過去の投稿 \($0)")
            }
        case .social: return [remote]
        }
    }

    private let store = HomeStore<Post>(loadPage: { timeline, before in
        let rows = posts(timeline)
        let offset = before.flatMap { cursor in rows.firstIndex { $0.entryID == cursor } }.map { $0 + 1 } ?? 0
        return Array(rows.dropFirst(offset).prefix(HomeStore<Post>.pageSize))
    }, loadEntries: { ids, timeline in
        let wanted = Set(ids)
        return posts(timeline).filter { wanted.contains($0.entryID) }
    })

    func prepare() async {
        if store.loading { await store.send(action: .reload) }
    }

    func shutdown() { store.shutdown() }

    func node() -> Node {
        let state = State(timeline: store.timeline, posts: store.posts, postCount: store.posts.count,
                          hasMore: store.hasMore, newPostCount: store.newPostCount,
                          error: store.error || store.viewportError || store.olderError)
        let timelines = HomeTimelineKind.allCases.map(\.rawValue)
        let actions = [
            Operation("selectTimeline", ["timeline": timelines.joined(separator: "|")],
                      choices: ["timeline": timelines]) { (input: Selection) in
                await self.store.send(action: .select(input.timeline))
            },
            Operation("reloadHome") { await self.store.send(action: .reload) },
            Operation("loadOlderPosts", enabled: store.canRequestOlder) { await self.store.send(action: .loadOlder) }
        ]
        return Node("home", state: state, actions: actions)
    }
}
