import Foundation

/// 通信と履歴の管理はホストに委ね、経路は認可が済んだ後でだけ決定する。
@MainActor
public protocol WorkspaceHost: AnyObject {
    func prepareSearchResult(_ destination: SearchDestination, visit: UUID) async -> MessageTarget?
    func didClose(_ route: ChatRoute)
    func searchSessionExpired()
}

public struct MessageTarget: Sendable {
    public let channelID: String
    public let directMessage: Bool
    public let loadedParentID: String?

    public init(channelID: String, directMessage: Bool, loadedParentID: String? = nil) {
        self.channelID = channelID
        self.directMessage = directMessage
        self.loadedParentID = loadedParentID
    }
}

@MainActor
public final class WorkspaceCore {
    public let navigation: WorkspaceNavigation
    public let search: GlobalSearchStore

    public init(client: any GlobalSearchClient, host: any WorkspaceHost,
                now: @escaping () -> Date = Date.init, calendar: Calendar = .autoupdatingCurrent) {
        let navigation = WorkspaceNavigation { [weak host] in host?.didClose($0) }
        self.navigation = navigation
        search = GlobalSearchStore(client: client, now: now, calendar: calendar,
            onExpiredSession: { [weak host] in host?.searchSessionExpired() },
            open: { [weak host] destination in
                guard navigation.state.selectedTab == .search else { return nil }
                let visit = navigation.state.tabVisit
                return Task { [weak host] in
                    // 別タブを経て検索に戻った場合も、古い結果で現在の画面を奪わない。
                    guard !Task.isCancelled, visit == navigation.state.tabVisit,
                          let target = await host?.prepareSearchResult(destination, visit: visit),
                          visit == navigation.state.tabVisit, !Task.isCancelled else { return }
                    navigation.send(action: .openConversation(channelID: target.channelID,
                        directMessage: target.directMessage, parentID: destination.parentID ?? target.loadedParentID))
                }
            })
    }

    public func shutdown() {
        search.shutdown()
        navigation.shutdown()
    }
}
