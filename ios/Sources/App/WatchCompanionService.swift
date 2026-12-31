import Foundation
import ZooCore

@MainActor
final class WatchCompanionService {
    private let currentWorkspace: @MainActor () -> WorkspaceStore?
    private let prepareWorkspace: @MainActor () async -> WorkspaceStore?
    private let refreshNotices: @MainActor (WorkspaceStore) async -> Void
    private let calls: SystemCallController
    private weak var workspace: WorkspaceStore?
    private var sessionID = UUID()
    private let controls = WatchControls()
    private var refreshTask: Task<Void, Never>?
    private var refreshID = UUID()

    convenience init(session: AppSession, calls: SystemCallController) {
        self.init(calls: calls, workspace: { session.workspace }, prepare: { await session.prepareForIncomingCall() })
    }

    init(calls: SystemCallController, workspace: @escaping @MainActor () -> WorkspaceStore?,
         prepare: @escaping @MainActor () async -> WorkspaceStore?,
         refresh: @escaping @MainActor (WorkspaceStore) async -> Void = { await $0.inbox.refresh(clearActionError: false) }) {
        currentWorkspace = workspace
        prepareWorkspace = prepare
        refreshNotices = refresh
        self.calls = calls
    }

    deinit { refreshTask?.cancel() }

    func snapshot() -> WatchSnapshot {
        let current = currentWorkspace()
        if workspace !== current {
            refreshID = UUID()
            refreshTask?.cancel()
            refreshTask = nil
            workspace = current
            sessionID = UUID()
        }
        guard let workspace, workspace.active else { return WatchSnapshot() }
        let notices = workspace.inbox.entries.prefix(10).map { entry in
            let actor = entry.actorName ?? entry.actorIDs.first.flatMap { workspace.people[$0]?.name } ?? "メンバー"
            let title = WatchControls.title(for: entry.kind)
            // Watchには本文や認証情報を複製せず、通知の種類と送信者だけを渡す。
            return WatchNotice(id: entry.id, title: title, detail: String(actor.prefix(80)),
                               date: entry.createdAt, unread: entry.isUnread)
        }
        return WatchSnapshot(sessionID: sessionID, call: calls.watchCall, notices: notices,
                             unreadCount: workspace.inbox.unreadCount, noticesLoading: workspace.inbox.loading,
                             noticeError: workspace.inbox.error, callError: workspace.calls.error)
    }

    func respond(to request: WatchRequest) async -> WatchReply {
        guard request.version == 1 else {
            return WatchReply(snapshot: WatchSnapshot(), error: "iPhoneとWatchのZooを更新してください。")
        }
        if request.action == .refresh {
            if currentWorkspace() == nil { _ = await prepareWorkspace() }
            let current = snapshot()
            if let workspace, workspace.active, refreshTask == nil {
                let id = refreshID
                let refreshNotices = refreshNotices
                // 通知APIの遅延で着信への応答を妨げず、同じ取得を重ねて起動しない。
                refreshTask = Task { [weak self] in
                    await refreshNotices(workspace)
                    guard self?.refreshID == id else { return }
                    self?.refreshTask = nil
                }
            }
            return WatchReply(snapshot: current)
        }
        let current = snapshot()
        let error = await controls.perform(requestSession: request.sessionID, requestCall: request.callID,
                                           session: current.sessionID, call: current.call?.id) {
            try await calls.performWatchAction(request)
        }
        return WatchReply(snapshot: snapshot(), error: error)
    }
}
