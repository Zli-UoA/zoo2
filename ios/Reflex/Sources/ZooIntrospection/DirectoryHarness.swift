import Foundation
import ZooCore

@MainActor
final class DirectoryHarness: DirectoryHost {
    private let navigation: WorkspaceNavigation
    private let fixture = DirectoryFixture()
    private(set) lazy var emojiCatalog = EmojiCatalog(client: fixture, kitchenImage: fixture.kitchenImage)
    private var emojiQuery = ""
    private var emojiKey: String?
    private lazy var store = DirectoryStore(client: fixture, host: self)
    private lazy var notifications = ChannelNotifications(userID: user.id, fetch: { [fixture] id in
        ChannelNotificationSettings(level: fixture.levels[id] ?? .mentions)
    }, write: { [fixture] id, level in
        fixture.levels[id] = level
        return (ChannelNotificationSettings(level: level), nil)
    }, observe: { [fixture] receive in
        let rows = fixture.levels.map { ChannelNotificationSetting(user_id: "me", channel_id: $0.key, notification_level: $0.value) }
        receive(ChannelNotificationSnapshot(rows: rows))
    })
    private lazy var threads = ChannelThreads(client: fixture)
    private var details: ThreadDetailsStore?
    private var detailsChannelID: String?
    private(set) lazy var inbox = InboxStore(client: fixture, userID: user.id, webBaseURL: URL(string: fixture.serverURL),
                                             isOfflineFailure: { _ in false })
    private var filters: [WorkspaceTab: DirectoryFilter] = [:]
    private var selection = DirectMessageSelection()
    private var dmConfirmation: String?
    private var browseText = ""
    private var includeArchived = false
    private var nextChannelID = 1
    private var error: String?
    let user = DirectoryFixture.user

    init(navigation: WorkspaceNavigation) {
        self.navigation = navigation
        store.receive(fixture.channels, states: fixture.readStates)
        store.applyPins(ChannelPins(pins: [], version: 0))
    }

    func name(for channel: Channel) -> String {
        channel.displayName(me: user, people: store.directory ?? [:],
                            groupMembers: store.channelMembers[channel.id]?.map(\.id) ?? [])
    }

    func resolveMember(id: String) async throws -> Person {
        guard let person = fixture.people.first(where: { $0.id == id }) else { throw ZooError.invalidResponse }
        return person
    }

    func channelBlocked(_ id: String) -> Bool { channel(id: id) == nil }
    func applyingDowngradeCheck(_ channel: Channel) -> Channel { channel }
    func channelDidChange(_ channel: Channel) {
        if channel.archive_at != nil, detailsChannelID == channel.id { details?.stop(); details = nil }
    }

    func directoryDidChange() { select(.reconcile) }

    var onLeave: ((String) -> Void)?

    func channelDidLeave(_ channel: Channel) async {
        onLeave?(channel.id)
        store.revokeChannel(channel.id)
        navigation.revokeChannel(channel.id)
        inbox.revokeChannel(channel.id)
        threads.revokeChannel(channel.id)
        store.receive(fixture.channels, states: fixture.readStates)
    }

    func report(_ error: any Error) { self.error = error.localizedDescription }

    func channel(id: String) -> Channel? { store.channels.first { $0.id == id } }
    func markRead<Row: ChatRow>(in id: String, through message: String, history: Bool,
                  timeline: ChatTimeline<Row>) async {
        await timeline.markRead(through: message, history: history, allowed: { self.isJoined(id) },
                                expired: {}, didRead: { self.store.didRead(id) }) {
            _ = try await self.fixture.markChannelRead(channelID: id)
        }
    }

    func callMembers(_ id: String) -> [Person] { store.channelMembers[id] ?? [] }
    func isJoined(_ id: String) -> Bool { store.joinedChannelIDs.contains(id) }

    func removeThread(_ parentID: String) async {
        fixture.removeThread(parentID)
        await threads.refresh()
    }

    func shutdown() {
        details?.stop()
        details = nil
        threads.shutdown()
        notifications.shutdown()
        emojiCatalog.shutdown()
        inbox.shutdown()
        store.shutdown()
    }

    func prepare(tab: WorkspaceTab) async {
        if tab == .notifications || navigation.state.path.last != nil {
            await emojiCatalog.send(action: .load())
            if emojiCatalog.emojiAccounts.isEmpty { await emojiCatalog.send(action: .loadAccounts) }
        }
        if tab == .notifications, inbox.loading { await inbox.send(action: .refresh) }
        if tab == .directMessages || tab == .channels, store.directory == nil {
            await store.send(action: .loadDirectory)
            await threads.send(action: .refresh)
        }
        let route = navigation.state.path.last
        if let id = route?.channelID {
            if store.channelMembers[id] == nil { await store.send(action: .loadMembers(id)) }
            if isJoined(id), notifications.level(for: id) == nil { await notifications.send(action: .load(id)) }
        }
        guard let parent = route?.parentID, let id = route?.channelID, let channel = channel(id: id) else {
            details?.stop()
            details = nil
            detailsChannelID = nil
            return
        }
        guard details?.threadID != parent || detailsChannelID != id else { return }
        details?.stop()
        fixture.registerThread(parent, channelID: id)
        let generation = UUID()
        let detail = ThreadDetailsStore(threadID: parent, client: fixture, context: { [weak self] in
            let current = self?.channel(id: id)
            return .init(channel: current ?? channel, user: DirectoryFixture.user, accessGeneration: generation,
                         available: current != nil, canCall: current?.canCall == true)
        }, report: { [weak self] in self?.report($0) }, refreshThreads: threads.refresh)
        details = detail
        detailsChannelID = id
        await detail.send(action: .load)
    }

    private var people: [Person] { Array((store.directory ?? [:]).values) }
    private func select(_ action: DirectMessageSelection.Action) {
        selection.send(action: action, people: people, userID: user.id, drafting: false)
    }

    private func visible(directMessages: Bool) -> [Channel] {
        let filter = filters[directMessages ? .directMessages : .channels] ?? DirectoryFilter()
        let visible = filter.visible(store.channels, directMessages: directMessages, joined: store.joinedChannelIDs,
                                     pins: store.pinnedChannelIDs, unread: store.unread, name: name)
        let pinned = store.pinnedChannelIDs.compactMap { id in visible.first { $0.id == id } }
        return pinned + visible.filter { !store.pinnedChannelIDs.contains($0.id) }
    }

    func channelIDs(directMessages: Bool) -> [String] { visible(directMessages: directMessages).map(\.id) }

    var forwardTargets: [String] {
        store.channels.filter { $0.canReceiveForward(by: user, joined: isJoined($0.id)) }.map(\.id)
    }

    private func open(_ channel: Channel, joined: Bool) {
        store.remember(channel, joined: joined)
        navigation.send(action: .openConversation(channelID: channel.id, directMessage: channel.is_dm))
    }

    private func mutate(_ operation: DirectoryStore.Mutation) async {
        error = nil
        do { try await store.send(mutation: operation) }
        catch { report(error) }
    }

    func node(_ base: Node, tab: WorkspaceTab, channelID: String?) -> Node {
        if let id = channelID {
            guard let channel = channel(id: id) else { return base }
            let base = emojiNode(base)
            if let details, navigation.state.path.last?.parentID != nil {
                return details.node(base)
            }
            return channelNode(base, channel: channel)
        }
        let direct = tab == .directMessages
        let list = visible(directMessages: direct)
        let ids = list.map(\.id)
        let state = DirectoryState(filter: filters[tab] ?? DirectoryFilter(), channels: list,
                                   pinnedIDs: store.pinnedChannelIDs.filter(ids.contains),
                                   unreadIDs: ids.filter(store.unread.contains),
                                   directoryError: error ?? store.pinUpdateError ?? store.readUpdateError)
        let node = base.adding(state: state, actions: [
            Operation("filterConversations", ["text": "string", "unreadOnly": "boolean"]) { (input: Filter) in
                self.filters[tab, default: DirectoryFilter()].send(action: .setText(input.text))
                self.filters[tab, default: DirectoryFilter()].send(action: .setUnreadOnly(input.unreadOnly))
            },
            Operation("refreshDirectory") {
                self.store.receive(self.fixture.channels, states: self.fixture.readStates)
                await self.store.send(action: .loadPins)
                await self.store.send(action: .loadDirectory)
                await self.threads.send(action: .refresh)
            },
            Operation("setChannelPinned", ["channelID": "string", "pinned": "boolean"],
                      choices: ["channelID": ids]) { (input: Pin) in
                guard let item = self.channel(id: input.channelID) else { return }
                await self.store.send(action: .setPinned(item, input.pinned))
            }
        ])
        return direct ? directNode(node) : channelsNode(node, list: list)
    }

    private struct EmojiState: Encodable {
        let emojiQuery: String
        let standardEmoji: [String]
        let customEmoji: [String]
        let accountEmoji: [String]
        let resolvedEmoji: String?
        let emojiLabel: String?
        let emojiImage: URL?
    }

    private func emojiNode(_ base: Node) -> Node {
        let display = emojiKey.flatMap { emojiCatalog.presentation(for: $0) }
        let state = EmojiState(emojiQuery: emojiQuery,
            standardEmoji: emojiCatalog.standard(matching: emojiQuery).map { $0.0 },
            customEmoji: emojiCatalog.custom(matching: emojiQuery).map { ":\($0.name):" },
            accountEmoji: emojiCatalog.accounts(matching: emojiQuery).map { ":@\($0.username):" },
            resolvedEmoji: emojiKey.map(emojiCatalog.canonical), emojiLabel: display?.label, emojiImage: display?.url)
        return base.adding(state: state, actions: [
            Operation("searchEmoji", ["text": "string"]) { (input: Text) in
                self.emojiQuery = input.text.trimmingCharacters(in: .whitespacesAndNewlines)
            },
            Operation("refreshEmoji") { await self.emojiCatalog.send(action: .load(force: true)) },
            Operation("refreshEmojiAccounts") { await self.emojiCatalog.send(action: .loadAccounts) },
            Operation("resolveEmoji", ["text": "string"]) { (input: Text) in
                self.emojiKey = input.text
                await self.emojiCatalog.send(action: .loadKitchen([input.text]))
            }
        ])
    }

    func openShortcutDM(to person: Person) async throws -> Channel {
        let channel = try await store.send(creation: .directMessage(userIDs: [person.id], encrypted: false))
        store.remember(channel, joined: true)
        return channel
    }

    private func startDM() async {
        error = nil
        dmConfirmation = nil
        do {
            let channel = try await store.send(creation: .directMessage(userIDs: selection.recipients.sorted(),
                                                                       encrypted: selection.encrypted))
            selection = DirectMessageSelection()
            open(channel, joined: true)
        } catch { report(error) }
    }

    func modal() -> Node? {
        guard let dmConfirmation else { return nil }
        return Node("confirmDMEncryption", state: ["message": dmConfirmation], actions: [
            Operation("cancelDMEncryption") { self.dmConfirmation = nil },
            Operation("confirmDMEncryption") { await self.startDM() }
        ])
    }

    private func directNode(_ base: Node) -> Node {
        let candidates = selection.candidates(people, userID: user.id, drafting: false)
        let state = DMState(candidates: candidates, recipientIDs: selection.recipients.sorted(),
                            encrypted: selection.encrypted, search: selection.search)
        var base = base
        if (filters[.directMessages] ?? DirectoryFilter()).showsSelfDM(store.channels, joined: store.joinedChannelIDs, me: user) {
            base = base.adding(actions: [Operation("openSelfDM") {
                do {
                    let channel = try await self.store.send(creation: .directMessage(userIDs: [self.user.id], encrypted: false))
                    self.open(channel, joined: true)
                } catch { self.report(error) }
            }])
        }
        return base.adding(state: state, actions: [
            Operation("searchRecipients", ["text": "string"]) { (input: Text) in self.select(.search(input.text)) },
            Operation("toggleRecipient", ["personID": "string"], choices: ["personID": candidates.map(\.id)]) { (input: Member) in
                if let person = candidates.first(where: { $0.id == input.personID }) { self.select(.toggle(person)) }
            },
            Operation("setDMEncryption", ["encrypted": "boolean"]) { (input: Encryption) in
                self.select(.setEncrypted(input.encrypted))
            },
            Operation("startDM") {
                self.dmConfirmation = self.selection.encryptionConfirmation(in: self.store.channels, userID: self.user.id)
                if self.dmConfirmation == nil { await self.startDM() }
            }
        ])
    }

    private func channelsNode(_ base: Node, list: [Channel]) -> Node {
        let matches = DirectoryFilter.browse(store.channels, joined: store.joinedChannelIDs,
                                             search: browseText, includeArchived: includeArchived)
        let readable = list.filter { $0.encrypted != true }
        let threadRows = readable.flatMap { threads.byChannel[$0.id] ?? [] }
        let state = ChannelsState(browse: matches, threads: threadRows, hasMoreThreads: threads.hasMore)
        var base = base
        if let recent = store.resumableChannel(in: navigation) {
            base = base.adding(actions: [Operation("reopenLastChannel") {
                self.navigation.send(action: .openConversation(channelID: recent.id, directMessage: false))
            }])
        }
        return base.adding(state: state, actions: [
            Operation("markChannelRead", ["channelID": "string"],
                      choices: ["channelID": readable.filter { store.unread.contains($0.id) }.map(\.id)]) { (input: ChannelID) in
                if let item = self.channel(id: input.channelID) { await self.store.send(action: .markRead(item)) }
            },
            Operation("browseChannels", ["text": "string", "includeArchived": "boolean"]) { (input: Browse) in
                self.browseText = input.text
                self.includeArchived = input.includeArchived
            },
            Operation("openListedChannel", ["channelID": "string"], choices: ["channelID": matches.map(\.id)]) { (input: ChannelID) in
                if let item = self.channel(id: input.channelID) { self.open(item, joined: false) }
            },
            Operation("createChannel", ["name": "string", "description": "string", "isPrivate": "boolean",
                                        "encrypted": "boolean"]) { (input: Create) in
                self.error = nil
                do {
                    let channel = try await self.store.send(creation: .channel(id: "new-\(self.nextChannelID)", name: input.name,
                        description: input.description, isPrivate: input.isPrivate, encrypted: input.encrypted))
                    self.nextChannelID += 1
                    self.open(channel, joined: true)
                } catch { self.report(error) }
            },
            Operation("loadMoreThreads") { await self.threads.send(action: .loadMore) },
            Operation("openListedThread", ["parentID": "string"], choices: ["parentID": threadRows.map(\.id)]) { (input: ThreadID) in
                guard let row = threadRows.first(where: { $0.id == input.parentID }), self.isJoined(row.channel_id) else { return }
                self.navigation.send(action: .openConversation(channelID: row.channel_id, directMessage: false, parentID: row.id))
            }
        ])
    }

    private func channelNode(_ base: Node, channel: Channel) -> Node {
        let id = channel.id
        let joined = isJoined(id)
        let members = store.channelMembers[id] ?? []
        let candidates = DirectoryFilter.candidates(people, excluding: members, search: "")
        let state = ChannelState(channel: channel, joined: joined, pinned: store.pinnedChannelIDs.contains(id),
                                 members: members, notificationLevel: joined ? notifications.level(for: id) : nil,
                                 directoryError: error ?? store.pinUpdateError ?? notifications.errors[id])
        var actions = [
            Operation("setPinned", ["pinned": "boolean"]) { (input: CurrentPin) in
                await self.store.send(action: .setPinned(channel, input.pinned))
            },
            Operation("loadMembers") { await self.store.send(action: .loadMembers(id)) }
        ]
        if joined {
            actions.append(Operation("setNotificationLevel", ["level": "all|mentions|mute"]) { (input: Level) in
                await self.notifications.send(action: .save(input.level, channelID: id))
            })
        } else if !channel.is_private && !channel.is_dm && channel.archive_at == nil {
            actions.append(Operation("joinChannel") { await self.mutate(.join(channel)) })
        }
        if channel.canLeave(by: user, joined: joined) {
            actions.append(Operation("leaveChannel") { await self.mutate(.leave(channel)) })
        }
        if channel.canAddMembers(by: user, joined: joined) {
            actions.append(Operation("addMember", ["personID": "string"],
                                     choices: ["personID": candidates.map(\.id)]) { (input: Member) in
                let person = try await self.resolveMember(id: input.personID)
                await self.mutate(.changeMember(channel, person: person, adding: true))
            })
        }
        if channel.canManage(by: user) {
            actions.append(Operation("updateChannel", ["name": "string", "description": "string"]) { (input: Edit) in
                let name = input.name.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty else { throw InvalidInput(message: "チャンネル名を入力してください。") }
                await self.mutate(.update(channel, name: name, description: input.description))
            })
            actions.append(Operation("archiveChannel") { await self.mutate(.archive(channel)) })
            let removable = members.filter { channel.canRemoveMember($0, by: user) }
            actions.append(Operation("removeMember", ["personID": "string"],
                                     choices: ["personID": removable.map(\.id)]) { (input: Member) in
                let person = try await self.resolveMember(id: input.personID)
                await self.mutate(.changeMember(channel, person: person, adding: false))
            })
        } else if channel.canAdminister(by: user) {
            actions.append(Operation("unarchiveChannel") { await self.mutate(.unarchive(channel)) })
        }
        return base.adding(state: state, actions: actions)
    }

    private struct Text: Decodable { let text: String }
    private struct Filter: Decodable { let text: String; let unreadOnly: Bool }
    private struct Pin: Decodable { let channelID: String; let pinned: Bool }
    private struct CurrentPin: Decodable { let pinned: Bool }
    private struct Browse: Decodable { let text: String; let includeArchived: Bool }
    private struct ChannelID: Decodable { let channelID: String }
    private struct ThreadID: Decodable { let parentID: String }
    private struct Create: Decodable { let name: String; let description: String; let isPrivate: Bool; let encrypted: Bool }
    private struct Edit: Decodable { let name: String; let description: String }
    private struct Member: Decodable { let personID: String }
    private struct Encryption: Decodable { let encrypted: Bool }
    private struct Level: Decodable { let level: ChannelNotificationLevel }

    private struct DirectoryState: Encodable {
        let filter: DirectoryFilter
        let channels: [Channel]
        let pinnedIDs: [String]
        let unreadIDs: [String]
        let directoryError: String?
    }
    private struct ChannelsState: Encodable {
        let browse: [Channel]
        let threads: [ChannelThreadSummary]
        let hasMoreThreads: Bool
    }
    private struct ChannelState: Encodable {
        let channel: Channel
        let joined: Bool
        let pinned: Bool
        let members: [Person]
        let notificationLevel: ChannelNotificationLevel?
        let directoryError: String?
    }
    private struct DMState: Encodable {
        let candidates: [Person]
        let recipientIDs: [String]
        let encrypted: Bool
        let search: String
    }
}

extension ThreadDetailsStore {
    private struct State: Encodable {
        let threadDetails: ThreadDetails?
        let threadError: String?
    }

    func node(_ base: Node) -> Node {
        var actions = [Operation("loadThreadDetails") { await self.send(action: .load) }]
        if details?.membership == "joined", details?.root_deleted == false {
            actions.append(Operation("leaveThread") { await self.send(action: .change(.leave)) })
        }
        if let headerAction {
            actions.append(Operation(isArchived ? "reopenThread" : "joinThread") {
                await self.send(action: .change(headerAction.action, joinAfterReopen: headerAction.joinsAfterReopen))
            })
        }
        return base.adding(state: State(threadDetails: details, threadError: error), actions: actions)
    }
}
