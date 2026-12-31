import Foundation
import Observation

public enum WorkspaceTab: String, CaseIterable, Codable, Sendable {
    case home, channels, directMessages, notifications, search, profile
}

public enum ProfileDestination: String, Hashable, Sendable { case settings }

public enum ChatRoute: Hashable, Sendable {
    case channel(String)
    case thread(channelID: String, parentID: String, focusComposer: Bool)

    public var channelID: String {
        switch self {
        case .channel(let id), .thread(let id, _, _): id
        }
    }

    public var parentID: String? {
        if case .thread(_, let parent, _) = self { return parent }
        return nil
    }
}

@Observable @MainActor
public final class WorkspaceNavigation {
    public struct State: Equatable, Sendable {
        public fileprivate(set) var homeVisible = true
        public fileprivate(set) var selectedTab: WorkspaceTab = .channels
        public fileprivate(set) var channelPath: [ChatRoute] = []
        public fileprivate(set) var dmPath: [ChatRoute] = []
        public fileprivate(set) var compactNavigation = false
        public fileprivate(set) var profileTab: WorkspaceTab?
        public fileprivate(set) var profilePath: [ProfileDestination] = []
        public fileprivate(set) var lastChannelID: String?
        public fileprivate(set) var tabVisit = UUID()

        public var path: [ChatRoute] {
            switch selectedTab {
            case .channels: channelPath
            case .directMessages: dmPath
            case .home, .search, .notifications, .profile: []
            }
        }

        public var availableTabs: [WorkspaceTab] {
            let tabs: [WorkspaceTab] = compactNavigation ? [.home, .channels, .search, .notifications] : WorkspaceTab.allCases
            return tabs.filter { $0 != .home || homeVisible }
        }

        public var canGoBack: Bool {
            profileTab == selectedTab || (selectedTab == .profile ? !profilePath.isEmpty : !path.isEmpty)
        }

        fileprivate var routes: [ChatRoute] { channelPath + dmPath }

        fileprivate mutating func select(_ requested: WorkspaceTab) {
            if compactNavigation, requested == .profile {
                presentProfile(on: selectedTab)
                return
            }
            let tab = compactNavigation && requested == .directMessages ? .channels : requested
            guard tab != selectedTab else { return }
            selectedTab = tab
            tabVisit = UUID()
        }

        fileprivate mutating func presentProfile(on tab: WorkspaceTab?) {
            guard tab != profileTab else { return }
            profileTab = tab
            profilePath = []
            // 直前に取得を始めた会話が後で届いても、プロフィールを閉じない。
            if tab != nil { tabVisit = UUID() }
        }

        fileprivate mutating func changeLayout(compact: Bool, channelIsDM: Bool) {
            guard compact != compactNavigation else { return }
            compactNavigation = compact
            let settings = profilePath
            if compact {
                // iPhone では DM とプロフィールのタブをチャンネルにまとめる。
                if selectedTab == .profile {
                    replace([], directMessage: false)
                    select(.channels)
                    presentProfile(on: .channels)
                    profilePath = settings
                } else if selectedTab == .directMessages {
                    if !dmPath.isEmpty { replace(dmPath, directMessage: false) }
                    select(.channels)
                }
                dmPath = []
            } else {
                if profileTab != .channels, channelIsDM {
                    dmPath = channelPath
                    channelPath = []
                    if selectedTab == .channels { select(.directMessages) }
                }
                if let tab = profileTab {
                    // 別のタブに残したプロフィールに勝手に切り替えない。
                    presentProfile(on: nil)
                    if tab == selectedTab {
                        select(.profile)
                        profilePath = settings
                    }
                }
            }
        }

        fileprivate mutating func replace(_ path: [ChatRoute], directMessage: Bool) {
            if directMessage {
                dmPath = path
            } else {
                if channelPath != path, profileTab == .channels { presentProfile(on: nil) }
                channelPath = path
                if let id = path.first?.channelID { lastChannelID = id }
            }
        }
    }

    public enum Action {
        case selectTab(WorkspaceTab)
        case setHomeVisible(Bool)
        case closeThread(ChatRoute)
        case openConversation(channelID: String, directMessage: Bool, parentID: String? = nil)
        case openThread(parentID: String, focusComposer: Bool)
        case goBack
        case openSettings
    }

    private enum Message {
        case viewAction(Action)
        case chatPath([ChatRoute], directMessage: Bool)
        case profilePath([ProfileDestination])
        case layout(compact: Bool, channelIsDM: Bool)
        case profile(WorkspaceTab?)
        case removeChannels(Set<String>)
        case shutdown
    }

    public private(set) var state = State()
    private let onClose: (ChatRoute) -> Void
    @ObservationIgnored private var active = true

    public init(onClose: @escaping (ChatRoute) -> Void) {
        self.onClose = onClose
    }

    public func send(action: Action) { update(.viewAction(action)) }

    /// NavigationStack は非表示のタブにも経路を返すため、反映先を明示する。
    public func synchronize(_ path: [ChatRoute], directMessage: Bool) {
        update(.chatPath(path, directMessage: directMessage))
    }

    public func changeLayout(compact: Bool, channelIsDM: Bool) {
        update(.layout(compact: compact, channelIsDM: channelIsDM))
    }

    public func presentProfile(on tab: WorkspaceTab?) { update(.profile(tab)) }
    public func synchronizeProfile(_ path: [ProfileDestination]) { update(.profilePath(path)) }
    public func revokeChannel(_ id: String) { update(.removeChannels([id])) }

    public func retainChannels(_ ids: Set<String>) {
        var previous = Set(state.routes.map(\.channelID))
        if let last = state.lastChannelID { previous.insert(last) }
        update(.removeChannels(previous.subtracting(ids)))
    }

    public func shutdown() { update(.shutdown) }

    private func update(_ message: Message) {
        guard active else { return }
        var next = state
        switch message {
        case .viewAction(.selectTab(let tab)):
            guard tab != .home || state.homeVisible else { return }
            next.select(tab)
        case .viewAction(.setHomeVisible(let visible)):
            next.homeVisible = visible
            if !visible, state.profileTab == .home {
                // ホームから開いた設定はチャンネル一覧の上に移し、操作を続けられるようにする。
                next.replace([], directMessage: false)
                next.select(.channels)
                next.presentProfile(on: .channels)
                next.profilePath = state.profilePath
            } else if !visible, state.selectedTab == .home {
                next.select(.channels)
            }
        case .viewAction(.openConversation(let id, let direct, let parent)):
            next.select(direct ? .directMessages : .channels)
            var path: [ChatRoute] = [.channel(id)]
            if let parent { path.append(.thread(channelID: id, parentID: parent, focusComposer: false)) }
            if next.profileTab == next.selectedTab { next.presentProfile(on: nil) }
            next.replace(path, directMessage: next.selectedTab == .directMessages)
        case .viewAction(.openThread(let parent, let focus)):
            guard case .channel(let id) = state.path.last else { return }
            let route = ChatRoute.thread(channelID: id, parentID: parent, focusComposer: focus)
            next.replace(state.path + [route], directMessage: state.selectedTab == .directMessages)
        case .viewAction(.closeThread(let route)):
            guard case .thread = route, state.path.last == route else { return }
            if state.selectedTab == .directMessages { next.dmPath.removeLast() }
            else { next.channelPath.removeLast() }
        case .viewAction(.goBack):
            if state.profileTab == state.selectedTab, state.profilePath.isEmpty {
                next.presentProfile(on: nil)
            } else if state.selectedTab == .profile || state.profileTab == state.selectedTab {
                _ = next.profilePath.popLast()
            } else if !state.path.isEmpty {
                next.replace(Array(state.path.dropLast()), directMessage: state.selectedTab == .directMessages)
            }
        case .viewAction(.openSettings):
            guard state.selectedTab == .profile || state.profileTab == state.selectedTab else { return }
            next.profilePath = [.settings]
        case .chatPath(let path, let direct):
            next.replace(path, directMessage: direct)
        case .layout(let compact, let channelIsDM):
            next.changeLayout(compact: compact, channelIsDM: channelIsDM)
        case .profile(let tab):
            next.presentProfile(on: tab)
        case .profilePath(let path):
            next.profilePath = path
        case .removeChannels(let ids):
            next.replace(state.channelPath.filter { !ids.contains($0.channelID) }, directMessage: false)
            next.dmPath.removeAll { ids.contains($0.channelID) }
            if let last = next.lastChannelID, ids.contains(last) { next.lastChannelID = nil }
        case .shutdown:
            active = false
            next = State()
        }
        guard next != state else { return }
        // 入力欄のフォーカスだけが変わった場合は同じスレッドが引き続き表示される。
        let remaining = next.routes
        let closed = Set(state.routes).filter { old in
            !remaining.contains { $0.channelID == old.channelID && $0.parentID == old.parentID }
        }
        state = next
        for route in closed { onClose(route) }
    }
}
