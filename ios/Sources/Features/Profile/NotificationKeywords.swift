import Foundation
import Observation

/// アカウント内の画面で読み込みと保存を共有し、保存後はサーバーが返した一覧で置き換える。
@Observable @MainActor
final class NotificationKeywords {
    private let client: any NotificationKeywordClient
    private var active = true
    private var request: Task<[NotificationKeyword], Error>?
    private(set) var entries: [NotificationKeyword]?
    private(set) var failed = false
    var onExpiredSession: (() -> Void)?
    var busy: Bool { request != nil }
    var enabled: Bool { active && !busy && !failed && entries != nil }

    init(client: any NotificationKeywordClient) { self.client = client }

    func refresh() async {
        guard active, !busy, !Task.isCancelled else { return }
        _ = await perform(nil)
    }

    @discardableResult
    func save(_ change: NotificationKeywordChange) async -> Bool {
        guard enabled, let entries else { return false }
        switch change {
        case .add(let entry):
            guard entry.issue(in: entries) == nil else { return false }
        case .setDelivery(let entry):
            guard entries.contains(where: { $0.id == entry.id && $0 != entry }) else { return false }
        case .remove(let word):
            guard entries.contains(where: { $0.id == Data(word.utf8) }) else { return false }
        }
        return await perform(change)
    }

    private func perform(_ change: NotificationKeywordChange?) async -> Bool {
        failed = false
        let task = Task { [client] in try await client.notificationKeywords(change) }
        request = task
        defer { request = nil }
        do {
            let result = try await task.value
            guard active else { return false }
            entries = result
            return true
        } catch {
            guard active else { return false }
            failed = true
            if case ZooError.expiredSession = error { onExpiredSession?() }
            return false
        }
    }

    func shutdown() {
        active = false
        request?.cancel()
        entries = nil
    }
}
