import Foundation
import ZooCore

/// 検索からの遷移で選択したメッセージは会話を閉じるまで保持する。
@MainActor
public protocol NavigationContent: AnyObject {
    var core: WorkspaceCore { get }
    func focus(_ destination: SearchDestination)
    func focusedMessageID(channelID: String, parentID: String?) -> String?
}

private struct TabInput: Decodable { let tab: WorkspaceTab }
private struct ChannelInput: Decodable { let channelID: String }
private struct ThreadInput: Decodable { let parentID: String; let focusComposer: Bool }
private struct TextInput: Decodable { let text: String }
private struct KindInput: Decodable { let kind: GlobalSearchKind }
private struct PeriodInput: Decodable { let period: SearchPeriod }
private struct ResultInput: Decodable { let rowID: String }

private struct RouteState: Encodable {
    let channelID: String
    let focusedMessageID: String?
    var parentIDs: [String]?
    var parentID: String?
    var focusComposer: Bool?
}

@MainActor
final class WorkspaceHarness {
    let content: any NavigationContent
    let directory: DirectoryHarness
    let home = HomeHarness()
    let chat: ChatHarness
    let calls: CallHarness
    let encryption = EncryptionHarness()
    let delivery = PushDelivery()
    let previews = LinkPreviewStore(server: "https://example.test", source: FixturePreview())
    var previewURLs: [ChatRoute: URL] = [:]
    let watch = WatchControls()
    let sessionID = UUID()
    let personal: PersonalHarness
    let account: AccountStore

    init(content: any NavigationContent, account: AccountStore, preferences: FixturePreferences) {
        personal = PersonalHarness(preferences: preferences)
        self.content = content
        self.account = account
        directory = DirectoryHarness(core: content.core)
        chat = ChatHarness(directory: directory)
        calls = CallHarness(directory: directory, chat: chat, encryption: encryption)
        directory.onChange = { [weak chat] in chat?.channelDidChange($0) }
        directory.onLeave = { [weak self] id in
            self?.chat.revoke(id)
            self?.previewURLs = self?.previewURLs.filter { $0.key.channelID != id } ?? [:]
        }
        personal.canUseMicrophone = { [weak calls] in calls?.hasCall == false && calls?.hasInvitation == false }
    }

    var core: WorkspaceCore { content.core }

    func prepare() async {
        core.navigation.send(action: .setHomeVisible(personal.settings.state.homeVisible))
        let tab = core.navigation.state.selectedTab
        if tab == .home { await home.prepare() }
        directory.inbox.setFederationEnabled(personal.settings.state.homeVisible)
        await directory.prepare(tab: tab)
        if let route = core.navigation.state.path.last, let channel = directory.channel(id: route.channelID) {
            let focused = content.focusedMessageID(channelID: route.channelID, parentID: route.parentID)
            chat.prepare(channel: channel, parentID: route.parentID, focusedMessageID: focused, searchItems: core.search.state.items)
        } else {
            chat.suspend()
        }
        if tab != .profile || core.navigation.state.profilePath.isEmpty || calls.hasCall || calls.hasInvitation {
            personal.settings.send(action: .stopMicrophone)
        }
        if tab == .profile, personal.settings.state.homeVisible, personal.profile.state.profile == nil, personal.profile.state.loadError == nil {
            await personal.profile.load()
        }
    }

    func shutdown() {
        delivery.cancel()
        previews.close()
        home.shutdown()
        chat.shutdown()
        directory.shutdown()
        core.shutdown()
        personal.shutdown()
    }

    func openMessage(channelID: String, messageID: String?) -> Bool {
        guard directory.isJoined(channelID), let channel = directory.channel(id: channelID) else { return false }
        let parent = messageID == DirectoryFixture.reply ? DirectoryFixture.parent : nil
        if let messageID {
            content.focus(.init(channelID: channelID, messageID: messageID, parentID: parent))
        }
        core.navigation.send(action: .openConversation(channelID: channelID, directMessage: channel.is_dm, parentID: parent))
        return true
    }

    func node() -> Node {
        if let modal = encryption.modal() ?? personal.modal(account: account) ?? directory.modal() { return modal }
        if calls.showingCall { return withWatch(calls.node(Node("call"), channelID: nil)) }
        let nav = core.navigation
        let state = nav.state
        let tab = state.selectedTab
        let screen: Node
        let route = state.path.last
        let channel = route.flatMap { directory.channel(id: $0.channelID) }
        let access = channel.map { chat.access(channel: $0, encryptionReady: encryption.isReady) }
        let canPost = access?.canPost == true
        switch tab {
        case .home:
            screen = home.node()
        case .channels, .directMessages:
            let direct = tab == .directMessages
            switch state.path.last {
            case nil:
                let ids = directory.channelIDs(directMessages: direct)
                screen = Node(tab.rawValue, state: ["channelIDs": ids], actions: [
                    Operation("openConversation", ["channelID": "string"], choices: ["channelID": ids]) { (input: ChannelInput) in
                        nav.send(action: .openConversation(channelID: input.channelID, directMessage: direct))
                    }
                ])
            case .channel(let id):
                let parents = chat.parentIDs(channelID: id, canPost: canPost)
                let route = RouteState(channelID: id, focusedMessageID: content.focusedMessageID(channelID: id, parentID: nil),
                                       parentIDs: parents)
                screen = Node("conversation", state: route, actions: [
                    Operation("openThread", ["parentID": "string", "focusComposer": "boolean"],
                              choices: ["parentID": parents]) { (input: ThreadInput) in
                        nav.send(action: .openThread(parentID: input.parentID, focusComposer: canPost && input.focusComposer))
                    }
                ])
            case .thread(let id, let parent, let focus):
                let route = RouteState(channelID: id, focusedMessageID: content.focusedMessageID(channelID: id, parentID: parent),
                                       parentID: parent, focusComposer: focus)
                screen = Node("thread", state: route)
            }
        case .profile:
            if state.profilePath.isEmpty {
                screen = Node("profile", actions: [Operation("openSettings") { nav.send(action: .openSettings) }])
            } else {
                screen = Node("settings")
            }
        case .notifications:
            screen = Node("notifications")
        case .search:
            screen = core.search.node()
        }

        var leaf = screen
        if let route, let channel, let access {
            leaf = chat.node(leaf, channel: channel, parentID: route.parentID, access: access) {
                nav.send(action: .closeThread(route))
            }
        }
        switch tab {
        case .notifications:
            leaf = directory.inbox.node(leaf, open: openMessage)
        case .channels, .directMessages:
            leaf = directory.node(leaf, tab: tab, channelID: route?.channelID)
        case .profile:
            leaf = personal.node(leaf, account: account)
            if !state.profilePath.isEmpty { leaf = encryption.node(leaf) }
        case .home, .search: break
        }
        leaf = calls.node(leaf, channelID: route?.channelID)
        leaf = integrations(leaf, previewRoute: access?.locked == true ? nil : route)
        let stack = Node("stack", actions: [
            Operation("goBack", enabled: state.canGoBack) { nav.send(action: .goBack) }
        ], child: leaf)
        let availableTabs = state.availableTabs.map(\.rawValue)
        let tabs = Node("tabs", actions: [
            Operation("selectTab", ["tab": availableTabs.joined(separator: "|")], choices: ["tab": availableTabs]) { (input: TabInput) in
                nav.send(action: .selectTab(input.tab))
            }
        ], child: stack)
        return Node("workspace", child: tabs)
    }
}

extension GlobalSearchStore {
    func node() -> Node {
        let periods = SearchPeriod.allCases.map(\.rawValue).joined(separator: "|")
        return Node("search", state: state, actions: [
            Operation("setText", ["text": "string"]) { (input: TextInput) in self.send(action: .setText(input.text)) },
            Operation("submit") { await self.send(action: .submit)?.value },
            Operation("selectKind", ["kind": GlobalSearchKind.allCases.map(\.rawValue).joined(separator: "|")]) { (input: KindInput) in
                await self.send(action: .selectKind(input.kind))?.value
            },
            Operation("selectPeriod", ["period": periods]) { (input: PeriodInput) in
                await self.send(action: .selectPeriod(input.period))?.value
            },
            Operation("setFilters", ["senders": "[string]", "channels": "[string]", "period": periods,
                                     "customAfter": "ISO8601", "customEnd": "ISO8601",
                                     "excludeBots": "boolean", "involvingMe": "boolean"]) { (input: SearchFilters) in
                if let error = input.selectionError { throw InvalidInput(message: error) }
                await self.send(action: .setFilters(input))?.value
            },
            Operation("resetFilters") { await self.send(action: .resetFilters)?.value },
            Operation("loadOlder", enabled: state.canLoadOlder) { await self.send(action: .loadOlder)?.value },
            Operation("retry", enabled: state.canRetry) { await self.send(action: .retry)?.value },
            Operation("openResult", ["rowID": "string"], choices: ["rowID": state.items.map(\.rowID)]) { (input: ResultInput) in
                await self.send(action: .openResult(rowID: input.rowID))?.value
            },
        ])
    }
}
