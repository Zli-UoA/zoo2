import Foundation
import Testing
import ZooCore
import ZooFixtures

@MainActor
private final class DelayedHost: WorkspaceHost {
    let started = AsyncStream<Void>.makeStream()
    var response: CheckedContinuation<MessageTarget?, Never>?
    var released: [String] = []
    var expired = false

    func prepareSearchResult(_ destination: SearchDestination, visit: UUID) async -> MessageTarget? {
        await withCheckedContinuation { continuation in
            response = continuation
            started.continuation.yield(())
        }
    }

    func didClose(_ route: ChatRoute) {
        if case .channel(let id) = route { released.append(id) }
    }
    func searchSessionExpired() { expired = true }
}

@MainActor
@Suite("ワークスペースの状態遷移")
struct WorkspaceTests {
    enum Change: CaseIterable { case revisit, revoke, encrypted, newSearch, logout, none }

    @Test("遅い応答は同じ検索結果を開いたままのときだけ適用する", arguments: Change.allCases)
    func delayedResult(change: Change) async throws {
        let host = DelayedHost()
        let core = WorkspaceCore(client: SearchFixture(), host: host)
        defer { core.shutdown() }
        core.navigation.send(action: .selectTab(.search))
        core.search.send(action: .setText("会議"))
        await core.search.send(action: .submit)?.value
        let opening = try #require(core.search.send(action: .openResult(rowID: "message-preview-m1")))
        Task { await opening.value; host.started.continuation.finish() }
        var iterator = host.started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        switch change {
        case .revisit:
            core.navigation.send(action: .selectTab(.profile))
            core.navigation.send(action: .selectTab(.search))
        case .revoke:
            core.search.revokeChannel(SearchFixture.channelID)
        case .encrypted:
            core.search.excludeEncryptedChannel(SearchFixture.channelID)
        case .newSearch:
            core.search.send(action: .setText("なし"))
            await core.search.send(action: .submit)?.value
        case .logout:
            core.shutdown()
            core.navigation.send(action: .selectTab(.search))
        case .none: break
        }
        host.response?.resume(returning: MessageTarget(channelID: SearchFixture.channelID, directMessage: true))
        await opening.value
        let state = core.navigation.state
        switch change {
        case .none:
            #expect(state.selectedTab == .directMessages)
            #expect(state.dmPath == [.channel(SearchFixture.channelID)])
        case .logout:
            #expect(state.selectedTab == .channels)
            #expect(core.search.state.text.isEmpty && core.search.state.items.isEmpty)
        default:
            #expect(state.selectedTab == .search && state.dmPath.isEmpty && state.channelPath.isEmpty)
        }
        #expect(!host.expired)
    }

    @Test("親投稿の削除時はプロフィール設定を残し、対象のスレッドだけ閉じる")
    func closeThreadBehindProfile() {
        var closed: [ChatRoute] = []
        let navigation = WorkspaceNavigation { closed.append($0) }
        navigation.changeLayout(compact: true, channelIsDM: false)
        navigation.send(action: .openConversation(channelID: "a", directMessage: false, parentID: "m"))
        navigation.send(action: .selectTab(.profile))
        navigation.send(action: .openSettings)
        navigation.send(action: .closeThread(.thread(channelID: "a", parentID: "old", focusComposer: false)))
        let thread = ChatRoute.thread(channelID: "a", parentID: "m", focusComposer: false)
        #expect(navigation.state.path.last == thread)
        navigation.send(action: .closeThread(thread))
        #expect(navigation.state.channelPath == [.channel("a")])
        #expect(navigation.state.profileTab == .channels)
        #expect(navigation.state.profilePath == [.settings])
        #expect(closed == [thread])
    }

    @Test("画面幅を変えても DM のスレッドを開いたまま履歴を保持する")
    func moveDMBetweenLayouts() {
        var closed: [ChatRoute] = []
        let navigation = WorkspaceNavigation { closed.append($0) }
        navigation.send(action: .openConversation(channelID: "dm", directMessage: true, parentID: "parent"))
        let path = navigation.state.dmPath
        navigation.changeLayout(compact: true, channelIsDM: false)
        #expect(navigation.state.selectedTab == .channels)
        #expect(navigation.state.channelPath == path)
        #expect(navigation.state.dmPath.isEmpty)
        navigation.changeLayout(compact: false, channelIsDM: true)
        #expect(navigation.state.selectedTab == .directMessages)
        #expect(navigation.state.channelPath.isEmpty)
        #expect(navigation.state.dmPath == path)
        #expect(closed.isEmpty)
    }

    @Test("プロフィール設定は表示中のタブからだけ幅変更後に引き継ぐ")
    func moveSettingsBetweenLayouts() {
        let navigation = WorkspaceNavigation { _ in }
        navigation.send(action: .selectTab(.profile))
        navigation.send(action: .openSettings)
        navigation.changeLayout(compact: true, channelIsDM: false)
        #expect(navigation.state.profileTab == .channels)
        #expect(navigation.state.profilePath == [.settings])
        navigation.changeLayout(compact: false, channelIsDM: false)
        #expect(navigation.state.selectedTab == .profile)
        #expect(navigation.state.profilePath == [.settings])
        navigation.changeLayout(compact: true, channelIsDM: false)
        navigation.send(action: .selectTab(.home))
        navigation.changeLayout(compact: false, channelIsDM: false)
        #expect(navigation.state.selectedTab == .home)
        #expect(navigation.state.profileTab == nil)
        #expect(navigation.state.profilePath.isEmpty)
    }

    @Test("ホームを非表示にすると開いていた設定をチャンネル一覧に移す")
    func hideHomeFromSettings() {
        let navigation = WorkspaceNavigation { _ in }
        navigation.changeLayout(compact: true, channelIsDM: false)
        navigation.send(action: .openConversation(channelID: "a", directMessage: false))
        navigation.send(action: .selectTab(.home))
        navigation.send(action: .selectTab(.profile))
        navigation.send(action: .openSettings)
        navigation.send(action: .setHomeVisible(false))
        navigation.send(action: .selectTab(.home))
        #expect(navigation.state.availableTabs == [.channels, .search, .notifications])
        #expect(navigation.state.selectedTab == .channels)
        #expect(navigation.state.channelPath.isEmpty)
        #expect(navigation.state.profileTab == .channels)
        #expect(navigation.state.profilePath == [.settings])
    }

    @Test("iPhone で通知から DM を開くとチャンネル一覧に重ねたプロフィールを閉じる")
    func openDirectMessageFromNotifications() {
        let navigation = WorkspaceNavigation { _ in }
        navigation.changeLayout(compact: true, channelIsDM: false)
        navigation.send(action: .selectTab(.profile))
        navigation.send(action: .openSettings)
        navigation.send(action: .selectTab(.notifications))
        navigation.send(action: .openConversation(channelID: "dm", directMessage: true))
        #expect(navigation.state.selectedTab == .channels)
        #expect(navigation.state.profileTab == nil)
        #expect(navigation.state.profilePath.isEmpty)
        #expect(navigation.state.channelPath == [.channel("dm")])
        #expect(navigation.state.dmPath.isEmpty)
    }

    @Test("最後の経路が閉じたときだけ履歴を解放し、失効したチャンネルには戻さない")
    func releaseHistory() {
        let host = DelayedHost()
        let core = WorkspaceCore(client: SearchFixture(), host: host)
        let nav = core.navigation
        nav.send(action: .openConversation(channelID: "a", directMessage: false, parentID: "m"))
        nav.send(action: .goBack)
        nav.send(action: .openConversation(channelID: "b", directMessage: true))
        #expect(host.released.isEmpty)
        nav.retainChannels(["b"])
        #expect(host.released == ["a"])
        #expect(nav.state.lastChannelID == nil)
        #expect(nav.state.path == [.channel("b")])
        nav.revokeChannel("b")
        core.shutdown()
        #expect(host.released == ["a", "b"])
    }
}
