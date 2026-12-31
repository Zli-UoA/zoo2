import Foundation
import ZooCore
import ZooFixtures
import ZooIntrospection

@MainActor
final class HeadlessWorkspace: WorkspaceHost, NavigationContent {
    private var focus: SearchDestination?

    private(set) lazy var core = WorkspaceCore(
        client: SearchFixture(), host: self,
        now: { Date(timeIntervalSince1970: 1_795_219_200) },
        calendar: Self.calendar
    )

    private static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }

    func prepareSearchResult(_ destination: SearchDestination, visit: UUID) async -> MessageTarget? {
        guard destination.channelID == SearchFixture.channelID else { return nil }
        focus = destination
        return MessageTarget(channelID: destination.channelID, directMessage: false)
    }

    func focus(_ destination: SearchDestination) { focus = destination }

    func focusedMessageID(channelID: String, parentID: String?) -> String? {
        guard let focus, focus.channelID == channelID, focus.parentID == parentID else { return nil }
        return focus.messageID
    }

    func didClose(_ route: ChatRoute) {
        guard focus?.channelID == route.channelID else { return }
        switch route {
        case .channel: focus = nil
        case .thread(_, let parentID, _):
            if focus?.parentID == parentID { focus = nil }
        }
    }

    func searchSessionExpired() { core.shutdown() }
}
