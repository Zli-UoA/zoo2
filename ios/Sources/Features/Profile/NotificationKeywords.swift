import Foundation
import Observation

/// アカウント内の画面で読み込みと保存を共有し、保存後はサーバーが返した一覧で置き換える。
@Observable @MainActor
final class NotificationKeywords {
    private let client: any NotificationKeywordClient
    private var active = true
    private var request: Task<[NotificationKeyword], Error>?
    private var refreshPending = false
    private(set) var entries: [NotificationKeyword]?
    private(set) var failed = false
    var onExpiredSession: (() -> Void)?
    var busy: Bool { request != nil }
    var enabled: Bool { active && !busy && !failed && entries != nil }

    init(client: any NotificationKeywordClient) { self.client = client }

    func refresh() async {
        guard active, !Task.isCancelled else { return }
        if busy {
            refreshPending = true
            return
        }
        _ = await perform(nil)
    }

    func pause() { refreshPending = false }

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
        var mutation = change
        var saved = false
        failed = false
        defer { request = nil }
        repeat {
            refreshPending = false
            let task = Task { [client, mutation] in try await client.notificationKeywords(mutation) }
            request = task
            do {
                let result = try await task.value
                guard active else { return false }
                if mutation != nil { saved = true }
                if !refreshPending { entries = result }
            } catch {
                guard active else { return false }
                if case ZooError.expiredSession = error {
                    onExpiredSession?()
                    refreshPending = false
                }
                failed = !refreshPending
            }
            // 前面へ戻った回数にかかわらず、次は一覧だけを取得する。
            mutation = nil
        } while active && refreshPending
        return saved
    }

    func shutdown() {
        active = false
        request?.cancel()
        entries = nil
    }
}
