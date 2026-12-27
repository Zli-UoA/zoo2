import Foundation
import ZooCore

extension InboxStore {
    private struct NoticeID: Decodable { let noticeID: String }
    private struct Response: Decodable { let noticeID: String; let accept: Bool }
    private struct State: Encodable {
        let entries: [InboxEntry]
        let unreadCount: Int
        let hasMore: Bool
        let pendingFollowIDs: [String]
        let error: String?
    }

    func node(_ base: Node, open: @escaping @MainActor (String, String?) -> Bool) -> Node {
        let pending = entries.filter(\.pendingFollow).map(\.noticeID)
        let state = State(entries: entries, unreadCount: unreadCount, hasMore: hasMore, pendingFollowIDs: pending, error: error)
        var actions = [
            Operation("refreshInbox") { await self.send(action: .refresh) },
            Operation("markNoticeRead", ["noticeID": "string"],
                      choices: ["noticeID": entries.filter(\.isUnread).map(\.noticeID)]) { (input: NoticeID) in
                if let entry = self.entries.first(where: { $0.noticeID == input.noticeID }) {
                    await self.send(action: .markRead(entry))
                }
            },
            Operation("respondToFollow", ["noticeID": "string", "accept": "boolean"],
                      choices: ["noticeID": pending]) { (input: Response) in
                if let entry = self.entries.first(where: { $0.noticeID == input.noticeID }) {
                    await self.send(action: .respond(entry, accept: input.accept))
                }
            },
            Operation("openNotice", ["noticeID": "string"],
                      choices: ["noticeID": entries.filter { $0.channelID != nil }.map(\.noticeID)]) { (input: NoticeID) in
                guard let entry = self.entries.first(where: { $0.noticeID == input.noticeID }) else { return }
                _ = await self.open(entry, via: open)
            }
        ]
        if hasMore && !loadingMore {
            actions.append(Operation("loadMoreNotices") { await self.send(action: .loadMore) })
        }
        if unreadCount > 0 {
            actions.append(Operation("markAllRead") { await self.send(action: .markAllRead) })
        }
        return base.adding(state: state, actions: actions)
    }
}
