import Foundation
import ZooCore

typealias InboxStore = ZooCore.InboxStore

extension HomeLiveHub: InboxHomeUpdates {}

extension InboxStore {
    convenience init(client: any InboxClient, userID: String, homeUpdates: HomeLiveHub? = nil) {
        self.init(client: client, userID: userID, webBaseURL: try? ConnectionSettings.secureURL(client.serverURL),
                  isOfflineFailure: { isOfflineFailure($0) }, homeUpdates: homeUpdates)
    }
}

@MainActor
final class ViewedNoticeReader {
    private var visits: [UUID: (ids: Set<String>, task: Task<Void, Never>)] = [:]

    @discardableResult
    func display(_ ids: Set<String>, in inbox: InboxStore) -> Task<Void, Never>? {
        var added = ids
        for (key, visit) in visits {
            let visible = visit.ids.intersection(ids)
            if visible.isEmpty {
                visits.removeValue(forKey: key)?.task.cancel()
            } else {
                visits[key]?.ids = visible
                added.subtract(visible)
            }
        }
        // 表示を続けている通知は、隣の通知の既読や新着で待機・再試行を始め直さない。
        guard !added.isEmpty else { return nil }
        let key = UUID()
        let task = Task { [weak self] in
            await inbox.markViewedNotices(added) { self?.visits[key]?.ids ?? [] }
        }
        visits[key] = (added, task)
        return task
    }
}
