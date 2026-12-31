import Foundation
import Observation
import ZooCore

enum WorkspaceSheet: Identifiable {
    case createChannel, createDirectMessage, browseChannels, profile, encryption, verification
    case draftDirectMessage(String)
    case channelDetails(Channel)
    case messageActions(MessageActionSheet)
    /// アプリのモーダル（`AppSurfaces`）。
    case appModal(String)

    var id: String {
        switch self {
        case .createChannel: "create-channel"
        case .createDirectMessage: "create-dm"
        case .draftDirectMessage: "draft-dm"
        case .browseChannels: "browse-channels"
        case .profile: "profile"
        case .encryption: "encryption"
        case .verification: "verification"
        case .channelDetails(let channel): "details-\(channel.id)"
        case .messageActions(let sheet): sheet.id.uuidString
        case .appModal(let id): "app-modal-\(id)"
        }
    }
}

struct AttachmentPickerTarget {
    let store: ConversationStore
    let parentID: String?

    @MainActor var remainingCount: Int {
        DraftAttachment.maximumCount - (store.draftAttachments[store.draftKey(parentID)]?.count ?? 0)
    }
}

struct ComposerFocusRequest: Identifiable {
    let id = UUID()
    let channelID: String
    let parentID: String?
}

@Observable @MainActor
final class WorkspaceStore: WorkspaceHost, DirectoryHost {
    private(set) var user: Person
    let client: any ChatClient
    let inbox: InboxStore
    /// ホーム（ActivityPub）のタイムライン。`/api/home/live` の接続は通知と共有する（`homeLive`）。
    let home: HomeStore
    let homeLive: HomeLiveHub
    let channelNotifications: ChannelNotifications
    let notificationKeywords: NotificationKeywords
    let threads: ChannelThreads
    @ObservationIgnored private(set) lazy var core = WorkspaceCore(client: client, host: self)
    var search: GlobalSearchStore { core.search }
    var navigation: WorkspaceNavigation { core.navigation }
    let appSurfaces: AppSurfaces
    let calls: CallStore
    @ObservationIgnored weak var systemCalls: SystemCallController?
    let videoPlayback = AttachmentVideoPlayback()
    let images: RemoteImageStore
    let linkPreviews: LinkPreviewStore
    let linkPreviewMeasurements = LinkPreviewMeasurements()
    let linkedMessages: LinkedMessages
    let forwardedMessages: ForwardedMessages
    let recentEmojis: RecentEmojiStore
    #if DEBUG
    var pendingCapture: String?
    var captureZapCatalog = false
    var captureNotificationKeywords = false

    private func openCaptureScreen() {
        guard let screen = pendingCapture else { return }
        pendingCapture = nil
        switch screen {
        case "01-channels", "17-channels-theme-topics": selectedTab = .channels
        case "18-home", "21-remote-profile": selectedTab = .home
        case "19-home-hidden": selectedTab = .channels
        case "20-home-setting":
            selectedTab = .profile
            profileSettingsShown = true
        case "11-unsupported-media", "02-conversation", "03-conversation-dark", "04-channel-details",
             "10-attachment-size", "12-blocked-attachment", "13-encrypted-video", "23-warm-mention":
            guard let channel = channels.first(where: { $0.id == PreviewChatClient.channelID }) else { return }
            selectedTab = .channels
            channelPath = [.channel(channel.id)]
            if screen == "04-channel-details" { presentedSheet = .channelDetails(channel) }
        case "05-direct-messages": selectedTab = .directMessages
        case "06-notifications": selectedTab = .notifications
        case "07-profile": selectedTab = .profile
        case "09-zap-catalog":
            selectedTab = .profile
            captureZapCatalog = true
        case "22-keyword-notifications":
            selectedTab = .profile
            profileSettingsShown = true
            captureNotificationKeywords = true
        case "08-settings":
            selectedTab = .profile
            profileSettingsShown = true
        case "15-pdf-navigation":
            // 会話と同じ画面を開く。PDF の全画面表示はテストが開く。
            pendingCapture = "02-conversation"
            openCaptureScreen()
        case "16-encrypt-dm-confirm":
            selectedTab = .directMessages
            presentedSheet = .createDirectMessage
        default: preconditionFailure("Unknown capture screen: \(screen)")
        }
    }
    #endif

    @ObservationIgnored private(set) lazy var channelDirectory = DirectoryStore(client: client, host: self)
    var channels: [Channel] { channelDirectory.channels }
    private(set) var people: [String: Person] = [:]
    var directory: [String: Person]? { channelDirectory.directory }
    var directoryFailed: Bool { channelDirectory.directoryFailed }
    var peopleDirectoryLoading: Bool { channelDirectory.peopleDirectoryLoading }
    var directoryLastFresh: Bool { channelDirectory.directoryLastFresh }
    private var peopleInFlight: Task<(people: [Person], fresh: Bool), Error>?
    private var peopleInFlightStamp = 0
    private var prefetchTasks: [String: Task<Void, Never>] = [:]
    private var prefetchedChannelIDs: Set<String> = []
    /// 開く前に先読みする未読チャンネルの上限（同時実行と、セッション中の試行の両方）。
    static let prefetchLimit = 3
    /// サーバーが平文だと返したが、暗号化チャンネルだったはずのチャンネル（格下げ。送信を止める）。
    private(set) var downgradedChannelIDs = Set<String>()
    @ObservationIgnored var onPeopleChanged: (() -> Void)?
    var unread: Set<String> { channelDirectory.unread }
    var markingReadChannelIDs: Set<String> { channelDirectory.markingReadChannelIDs }
    var readUpdateError: String? { channelDirectory.readUpdateError }
    var joinedChannelIDs: Set<String> { channelDirectory.joinedChannelIDs }
    var pinnedChannelIDs: [String] { channelDirectory.pinnedChannelIDs }
    var pinsError: String? { channelDirectory.pinsError }
    var updatingPin: Bool { channelDirectory.updatingPin }
    var pinUpdateError: String? { channelDirectory.pinUpdateError }
    /// テーマトピック（チャンネルのカテゴリ）。取得に失敗しても、最後に分かった一覧を使い続ける。
    private(set) var themeTopics: [ThemeTopic] = []
    private var hasFetchedThemeTopics = false
    /// 進行中の取得。呼び出し元（前面復帰の `.task` など）が取り消されても、取得そのものは続けて結果を反映する。
    @ObservationIgnored private var themeTopicsTask: (id: UUID, task: Task<Void, Never>)?
    /// 取得中に届いた要求。完了後に 1 回だけ取り直す（取得前に始まった管理者の変更を取りこぼさない）。
    @ObservationIgnored private var themeTopicsReloadPending = false
    let themeTopicFolders: ThemeTopicFolderState
    var channelMembers: [String: [Person]] { channelDirectory.channelMembers }
    var memberErrors: [String: String] { channelDirectory.memberErrors }
    private var groupMembers: [String: [String]] = [:]
    let emojiCatalog: EmojiCatalog
    var emojis: [WorkspaceEmoji] { emojiCatalog.emojis }
    var emojiError: String? { emojiCatalog.emojiError }
    var emojiAccounts: [EmojiAccount] { emojiCatalog.emojiAccounts }
    var emojiAccountError: String? { emojiCatalog.emojiAccountError }
    private(set) var loading = false
    private var refreshAfterLeavePending = false
    private(set) var hasLoaded = false
    var pinsReady: Bool { channelDirectory.pinsReady }
    var directoryReady: Bool { hasLoaded && pinsReady }
    var directoryLoading: Bool { !directoryReady && (loading || error == nil) }
    var updatingChannels: Set<String> { channelDirectory.updatingChannels }
    var error: String?
    var selectedTab: WorkspaceTab {
        get { navigation.state.selectedTab }
        set { navigation.send(action: .selectTab(newValue)) }
    }
    private var tabVisit: UUID { navigation.state.tabVisit }
    var channelPath: [ChatRoute] {
        get { navigation.state.channelPath }
        set { navigation.synchronize(newValue, directMessage: false) }
    }
    var dmPath: [ChatRoute] {
        get { navigation.state.dmPath }
        set { navigation.synchronize(newValue, directMessage: true) }
    }
    var compactNavigation: Bool {
        get { navigation.state.compactNavigation }
        set {
            guard newValue != compactNavigation else { return }
            let direct = channelPath.first.map { first in channels.contains { $0.id == first.channelID && $0.is_dm } } ?? false
            navigation.changeLayout(compact: newValue, channelIsDM: direct)
        }
    }
    var profileTab: WorkspaceTab? {
        get { navigation.state.profileTab }
        set { navigation.presentProfile(on: newValue) }
    }
    var profileSettingsShown: Bool {
        get { !navigation.state.profilePath.isEmpty }
        set { navigation.synchronizeProfile(newValue ? [.settings] : []) }
    }
    @ObservationIgnored private(set) lazy var profile = ProfileStore(client: client) { [weak self] in
        self?.onExpiredSession?()
    }
    var presentedSheet: WorkspaceSheet?
    var attachmentPickerTarget: AttachmentPickerTarget?
    var showingPhotos = false
    var showingFiles = false
    var composerFocusRequest: ComposerFocusRequest?

    var resumableChannel: Channel? { channelDirectory.resumableChannel(in: navigation) }

    func reopenLastChannel() {
        guard let channel = resumableChannel else { return }
        navigation.send(action: .openConversation(channelID: channel.id, directMessage: false))
    }

    var path: [ChatRoute] { navigation.state.path }
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    @ObservationIgnored private var conversations: [String: ConversationStore] = [:]
    /// 暗号化チャンネルの復号と送信、初回設定と解錠（#685）。プレビューなどでは `nil`。
    var encryptionStorageUnavailable = false
    var e2ee: E2eeController? {
        didSet {
            oldValue?.onEncryptionHistoryReloaded = nil
            e2ee?.onEncryptionHistoryReloaded = { [weak self] in self?.refreshEncryptionPolicy() }
        }
    }
    private(set) var active = true
    private var destinationGeneration = UUID()
    private var channelGeneration: UUID { channelDirectory.channelGeneration }
    var channelRevocationGenerations: [String: UUID] { channelDirectory.channelRevocationGenerations }
    private var resolvedAuthors: [String: Person] = [:]
    private var readStateRevision: UUID { channelDirectory.readStateRevision }

    init(client: any ChatClient, user: Person, recentEmojiDefaults: UserDefaults? = .standard, calls: CallStore? = nil,
         linkPreviewSync: SyncSession? = nil, imageDisk: RemoteImageDiskCache = .shared, imageSession: URLSession? = nil) {
        self.client = client
        self.linkPreviews = LinkPreviewStore(server: client.serverURL, sync: linkPreviewSync)
        self.linkedMessages = LinkedMessages(client: client)
        self.forwardedMessages = ForwardedMessages(resolve: client.resolveForwards)
        self.user = user
        images = RemoteImageStore(namespace: client.serverURL + "|" + user.id, disk: imageDisk, session: imageSession)
        self.calls = calls ?? CallStore(client: client, userID: user.id)
        recentEmojis = RecentEmojiStore(server: client.serverURL, userID: user.id, defaults: recentEmojiDefaults)
        themeTopicFolders = ThemeTopicFolderState(server: client.serverURL, userID: user.id, defaults: recentEmojiDefaults)
        // 端末に保存するのは本番（標準の UserDefaults）だけ。テストの注入先では保存しない。
        let emojiStorage = recentEmojiDefaults === UserDefaults.standard
            ? EmojiCatalogStore(server: client.serverURL, userID: user.id) : nil
        emojiCatalog = EmojiCatalog(client: client, storage: emojiStorage, kitchenImage: ReactionEmoji.kitchenImageURL)
        let homeLive = HomeLiveHub { refresh in try await client.observeHomeUpdates(refresh: refresh) }
        self.homeLive = homeLive
        let inbox = InboxStore(client: client, userID: user.id, homeUpdates: homeLive)
        // 「ホームを表示」がオフなら、連合の通知も最初から取らない。
        inbox.setFederationEnabled(HomeVisibilityPreference.isVisible(in: recentEmojiDefaults))
        self.inbox = inbox
        home = HomeStore(client: client, userID: user.id, server: client.serverURL, live: homeLive,
                         defaults: recentEmojiDefaults)
        channelNotifications = ChannelNotifications(client: client, userID: user.id)
        notificationKeywords = NotificationKeywords(client: client)
        threads = ChannelThreads(client: client)
        appSurfaces = AppSurfaces(client: client)
        self.calls.onWillStart = { [weak self] in self?.videoPlayback.stop() }
        self.calls.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        emojiCatalog.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        inbox.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        home.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        channelNotifications.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        notificationKeywords.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        threads.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        appSurfaces.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
    }

    /// 本人の情報。`/api/users/me` は `avatar_url` を返さないので、同期済みの共有ユーザーを優先する（プロフィール画面と同じ）。
    var selfPerson: Person { people[user.id] ?? user }

    /// 自分自身との DM（メモ用）を作って（あれば返る）開く。待っている間に別の画面へ移っていたら、移動しない。
    func openSelfDirectMessage() async {
        guard active else { return }
        let epoch = UUID()
        destinationGeneration = epoch
        let visit = tabVisit
        // NavigationLink は destinationGeneration を変えずに path を更新するので、経路も比べる。
        let startedDMPath = dmPath
        let startedChannelPath = channelPath
        func unchanged() -> Bool {
            destinationGeneration == epoch && visit == tabVisit
                && dmPath == startedDMPath && channelPath == startedChannelPath
        }
        do {
            let channel = try await channelDirectory.send(creation: .directMessage(userIDs: [user.id], encrypted: false))
            try Task.checkCancellation()
            guard active, unchanged() else { return }
            addAndOpen(channel, members: [user.id])
        } catch {
            if unchanged() { report(error) }
        }
    }

    func name(for channel: Channel) -> String {
        channel.displayName(me: selfPerson, people: people, directory: directory, groupMembers: groupMembers[channel.id] ?? [])
    }

    func loadedLinkedMessage(channelID: String, messageID: String) -> Message? {
        guard path.last?.channelID == channelID, let store = conversations[channelID], !store.blocked,
              !store.showingCachedMessages, !store.loading, store.syncError == nil else { return nil }
        let parentID: String?
        if case .thread(_, let id, _) = path.last { parentID = id } else { parentID = nil }
        return store.messages.first { $0.id == messageID && $0.deleted_at == nil && $0.parent_id == parentID }
    }

    func linkChannelEncrypted(_ channel: Channel) -> Bool {
        channel.encrypted == true || channel.channel_name.hasPrefix("edm:") || encryptionStorageUnavailable || downgradedChannelIDs.contains(channel.id) ||
        linkedMessages.encryptedChannelIDs.contains(channel.id) ||
        conversations[channel.id]?.messages.contains { $0.ciphertext != nil || $0.epoch != nil } == true
    }

    func updateCurrentUser(_ current: Person) {
        guard active, current.id == user.id, current != user else { return }
        user = current
    }

    func directMessagePeer(for channel: Channel) -> Person? {
        channel.directMessagePeer(me: selfPerson, people: people, directory: directory)
    }

    func refresh() async {
        guard active, !loading else { return }
        let epoch = channelGeneration
        loading = true
        var readRevision = readStateRevision
        defer {
            loading = false
            if refreshAfterLeavePending {
                refreshAfterLeavePending = false
                Task { await refresh() }
            }
        }
        // 共有ユーザーの同期は一覧・未読の反映を待たせない。完了後に別の世代ガードで反映する。
        // 取得中の更新が重なっても 1 件にまとめ、遅れた応答が新しい結果を上書きしないようにする。
        let sharedPeople = peopleInFlight
        let peopleTask = sharedPeople ?? Task { try await client.peopleSnapshot() }
        if sharedPeople == nil { peopleInFlightStamp = channelDirectory.beginPeopleFetch() }
        let peopleStamp = peopleInFlightStamp
        peopleInFlight = peopleTask
        var peopleHandedOff = false
        defer { if !peopleHandedOff, sharedPeople == nil { peopleTask.cancel(); peopleInFlight = nil } }
        do {
            let channels = try await client.channels()
            // 一覧のキャッシュ除外が終わった世代で既読状態を取得する。
            var states = try await client.readStates()
            try Task.checkCancellation()
            guard active, channelGeneration == epoch else { return }
            // 取得中に既読位置が変わると応答の前後を判定できないため、更新後の状態を再取得する。
            while readRevision != readStateRevision {
                readRevision = readStateRevision
                states = try await client.readStates(allowCached: false)
                try Task.checkCancellation()
                guard active, channelGeneration == epoch else { return }
            }
            let removedIDs = Set(self.channels.map(\.id)).union(conversations.keys)
                .subtracting(channels.filter { $0.deleted_at == nil }.map(\.id))
            let listed = channels.filter { $0.deleted_at == nil }.map { reconcileChannel($0, confirmsWrite: true) }
            channelDirectory.receive(listed, states: states, removedIDs: removedIDs)
            peopleHandedOff = true
            Task { await applyPeople(peopleTask, epoch: epoch, stamp: peopleStamp) }
            #if DEBUG
            openCaptureScreen()
            #endif
            let visibleIDs = Set(self.channels.map(\.id))
            for id in visibleIDs { calls.authorizeChannel(id) }
            navigation.retainChannels(visibleIDs)
            for (id, conversation) in conversations {
                if let channel = self.channels.first(where: { $0.id == id }) { conversation.update(channel) }
                else {
                    conversation.shutdown()
                    conversations[id] = nil
                }
            }
            hasLoaded = true
            error = nil
            prefetchUnread(states)
            let groups = Set(self.channels.filter(\.isGroupDM).map(\.id))
            if !groups.isEmpty {
                let members = try await client.dmMemberships()
                try Task.checkCancellation()
                guard active, channelGeneration == epoch else { return }
                groupMembers = Dictionary(grouping: members.filter { groups.contains($0.channel_id) }, by: \.channel_id)
                    .mapValues { $0.map(\.user_id) }
            } else { groupMembers = [:] }
        } catch { report(error) }
    }

    /// 全員が必要な画面用。取得前は共有ユーザーだけを返す。
    var directoryPeople: [Person] { Array((directory ?? people).values) }

    /// 全員が必要な画面を開くたびに呼ぶ。同時に開いた画面は進行中の取得を共有し、再訪時は shape の差分で最新にする。
    func loadDirectory() async { await channelDirectory.send(action: .loadDirectory) }

    func directoryDidChange() { onPeopleChanged?() }

    /// 未読チャンネルの最新の窓を、開く前に保存しておく。非暗号化のチャンネルだけを、1 回ずつ（セッション中）、
    /// live に追いついた時点で止める。開いた会話の同期とは同じキーに書かないよう、開いたら中断する。
    private func prefetchUnread(_ states: [ChannelReadState]) {
        guard active else { return }
        // 枠を使い切った後は、未読やチャンネルの数にかかわらず何も探索しない。
        guard prefetchTasks.count < Self.prefetchLimit, prefetchedChannelIDs.count < Self.prefetchLimit else { return }
        let byID = Dictionary(channels.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let unreadStates = states.filter(\.has_unread).sorted { ($0.last_read_at ?? "") > ($1.last_read_at ?? "") }
        for state in unreadStates {
            guard prefetchTasks.count < Self.prefetchLimit, prefetchedChannelIDs.count < Self.prefetchLimit else { break }
            guard let channel = byID[state.channel_id],
                  channel.encrypted != true, channel.deleted_at == nil, channel.archive_at == nil,
                  !prefetchedChannelIDs.contains(channel.id), conversations[channel.id] == nil,
                  !path.contains(where: { $0.channelID == channel.id }) else { continue }
            prefetchedChannelIDs.insert(channel.id)
            let id = channel.id
            let task = Task { [weak self] in
                guard let self else { return }
                var retry = true
                // 最新の窓を取得できたのに保存に失敗したときだけ、次の応答を待たず 1 秒後に取り直す（20 秒の上限まで）。
                // 閲覧の拒否など、取得できなかったときは再試行せず終了する。
                while retry, !Task.isCancelled {
                    var unsaved = false
                    // 保存できたら購読全体を止める（読み取りの子タスクだけでなく、購読を持つこのタスクを止める）。
                    var attemptTask: Task<Void, Never>?
                    let attempt = Task { @MainActor in
                        do {
                            try await client.observeMessageFeed(channelID: id, request: MessageFeedRequest()) { update in
                                guard update.messages != nil, !update.fromCache, update.settled else { return }
                                unsaved = !update.persisted
                                attemptTask?.cancel()
                            }
                        } catch {}
                    }
                    attemptTask = attempt
                    await withTaskCancellationHandler { await attempt.value } onCancel: { attempt.cancel() }
                    retry = unsaved
                    if retry { try? await Task.sleep(for: .seconds(1)) }
                }
                prefetchTasks[id] = nil
            }
            prefetchTasks[id] = task
            // 追いつけないまま接続を持ち続けないよう、一定時間で止める。
            Task { try? await Task.sleep(for: .seconds(20)); task.cancel() }
        }
    }

    private func cancelPrefetch(_ channelID: String) {
        prefetchTasks[channelID]?.cancel()
        prefetchTasks[channelID] = nil
    }

    private func applyPeople(_ task: Task<(people: [Person], fresh: Bool), Error>, epoch: UUID, stamp: Int) async {
        let result: Result<(people: [Person], fresh: Bool), Error>
        do { result = .success(try await task.value) } catch { result = .failure(error) }
        if peopleInFlight == task { peopleInFlight = nil }
        guard active, channelGeneration == epoch else { return }
        let people: [Person], fresh: Bool
        switch result {
        case .success(let value): (people, fresh) = (value.people, value.fresh)
        case .failure(let error):
            // 認証切れは、従来どおり refresh の失敗と同じ経路で伝える。
            if case ZooError.expiredSession = error { report(error) }
            return
        }
        let previousPeople = self.people
        let previousDirectory = directory
        self.people = Dictionary(people.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        self.people.merge(resolvedAuthors) { current, _ in current }
        channelDirectory.receiveSharedPeople(people, fresh: fresh, stamp: stamp)
        // 全件名簿だけが変わった場合（無効化・再有効化など）も、Siri の候補の再登録のために通知する。
        if self.people != previousPeople || directory != previousDirectory { onPeopleChanged?() }
    }

    func run() async {
        if !hasLoaded {
            // 一覧全体の控えを読めたときは、テーマトピックの控えも読み済み（同じキーを読み直さない）。
            var restoredWorkspace = false
            do {
                let epoch = channelGeneration
                if let cached = try await client.cachedWorkspace(), active, !hasLoaded, !Task.isCancelled,
                   channelGeneration == epoch {
                    if let pins = cached.pins { channelDirectory.applyPins(pins) }
                    if let topics = cached.themeTopics, !hasFetchedThemeTopics { themeTopics = topics.validTopics }
                    let listed = cached.channels.filter { $0.deleted_at == nil }.map { applyingDowngradeCheck($0) }
                    channelDirectory.receive(listed, states: cached.readStates)
                    people = Dictionary(cached.people.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                    hasLoaded = true
                    restoredWorkspace = true
                    onPeopleChanged?()
                } else if let cachedPeople = try await client.cachedPeople(), active, !hasLoaded, !Task.isCancelled,
                          channelGeneration == epoch {
                    people = Dictionary(cachedPeople.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                    onPeopleChanged?()
                }
            } catch { report(error) }
            if !restoredWorkspace { await restoreCachedThemeTopics() }
        }
        while active, !Task.isCancelled {
            await refresh()
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
        }
    }

    func runPins(initialLoadTimeout: Duration = .seconds(10)) async {
        await channelDirectory.runPins(initialLoadTimeout: initialLoadTimeout)
    }

    func markChannelRead(_ channel: Channel) async { await channelDirectory.send(action: .markRead(channel)) }

    /// 保存済みのテーマトピックで、取得を待たずにフォルダへ分ける。
    /// 共有ユーザーなど他の控えがなく一覧を復元できなかったときも、テーマトピックだけは使う。
    /// 取得済みの結果は、古い控えで上書きしない。
    func restoreCachedThemeTopics() async {
        guard active, !hasFetchedThemeTopics, themeTopics.isEmpty, !Task.isCancelled else { return }
        guard let cached = try? await client.cachedThemeTopics(), active,
              !Task.isCancelled, !hasFetchedThemeTopics, themeTopics.isEmpty else { return }
        themeTopics = cached.validTopics
    }

    /// テーマトピックを読み直す。前面に戻ったときと、一覧を引っ張って更新したときに呼ぶ（Web の表示切替・Android の再接続と同じ契機）。
    /// 変更は管理者の操作に限られるため、定期的には取り直さない。
    func loadThemeTopics() async {
        guard active else { return }
        if let running = themeTopicsTask {
            themeTopicsReloadPending = true
            await running.task.value
            return
        }
        let id = UUID()
        // 本体の終わりで自分の登録だけを外す。ループの条件から解除までに中断点が無いため、
        // 終了前に届いた要求は次の反復で、終了後に届いた要求は新しい取得で扱う。
        let task = Task { [weak self] in
            guard let self else { return }
            defer { if themeTopicsTask?.id == id { themeTopicsTask = nil } }
            repeat {
                themeTopicsReloadPending = false
                await fetchThemeTopics()
            } while themeTopicsReloadPending && active && !Task.isCancelled
        }
        themeTopicsTask = (id, task)
        await task.value
    }

    private func fetchThemeTopics() async {
        do {
            let registry = try await client.themeTopics()
            guard active, !Task.isCancelled else { return }
            themeTopics = registry.validTopics
            hasFetchedThemeTopics = true
        } catch {
            guard active, !Task.isCancelled else { return }
            // 取得の失敗で参加中のチャンネルやフォルダを隠さない。セッション切れだけは伝える。
            if case ZooError.expiredSession = error { report(error) }
        }
    }

    func loadPins() async { await channelDirectory.send(action: .loadPins) }

    func setChannelPinned(_ channel: Channel, pinned: Bool) async {
        await channelDirectory.send(action: .setPinned(channel, pinned))
    }

    /// 暗号化チャンネルとして見たことがあるのに、サーバーが平文のチャンネルだと返したときは（格下げ）、暗号化チャンネルとして
    /// 扱い続け、送信を止めて警告する（docs/e2ee.md の「格下げの検出」）。
    private func reconcileChannel(_ incoming: Channel, confirmsWrite: Bool = false) -> Channel {
        applyingDowngradeCheck(channelDirectory.reconcile(incoming, confirmsWrite: confirmsWrite))
    }

    func applyingDowngradeCheck(_ reconciled: Channel) -> Channel {
        var channel = reconciled.withoutEncryptionOverride
        if encryptionStorageUnavailable {
            if channel.encrypted != true {
                channel.encrypted = true
                channel.encryptionIsLocalOverride = true
            }
            return channel
        }
        guard let e2ee else { return channel }
        e2ee.rememberEncryptedChannels([channel])
        if e2ee.isDowngraded(channel) {
            if !downgradedChannelIDs.contains(channel.id) { downgradedChannelIDs.insert(channel.id) }
            channel.encrypted = true
            channel.encryptionIsLocalOverride = true
        } else if downgradedChannelIDs.contains(channel.id) {
            downgradedChannelIDs.remove(channel.id)
        }
        return channel
    }

    private func refreshEncryptionPolicy() {
        guard active else { return }
        channelDirectory.refreshEncryptionPolicy()
        for conversation in conversations.values {
            conversation.update(applyingDowngradeCheck(conversation.channel))
        }
    }

    func loadMembers(channelID: String) async {
        await channelDirectory.send(action: .loadMembers(channelID))
    }

    func resolveMember(id: String) async throws -> Person {
        if let person = people[id] { return person }
        return try await client.person(id: id)
    }

    func channelBlocked(_ id: String) -> Bool { conversations[id]?.blocked == true }

    func channelDidChange(_ channel: Channel) {
        conversations[channel.id]?.update(channel)
        if channel.archive_at != nil, calls.channel?.id == channel.id { calls.finish() }
    }

    func channelDidLeave(_ current: Channel) async {
        if channels.contains(where: { $0.id == current.id }) { revokeChannel(current.id) }
        guard !current.is_private, !current.is_dm else { return }
        // 退出で詳細画面が閉じても、共有の一覧から閲覧可能な公開チャンネルを復元する。
        if loading { refreshAfterLeavePending = true }
        else { await Task { await refresh() }.value }
    }

    func mentionIdentity(_ username: String) -> Bool? {
        if ["channel", "here"].contains(username.lowercased()) { return true }
        guard let person = people.values.first(where: { $0.user_name.caseInsensitiveCompare(username) == .orderedSame }) else { return nil }
        return person.id == user.id
    }

    /// 暗号化メッセージでは、復号した `mentions` にある `@name` だけを、メンションとして表示する（本文だけの `@name` は、
    /// 通知も出ていないので、メンションに見せない。docs/e2ee.md の「Megolm の平文」）。
    func mentionIdentity(_ username: String, in message: Message) -> Bool? {
        guard let mentions = message.e2eeMentions else { return mentionIdentity(username) }
        switch username.lowercased() {
        case "channel": return mentions.channel ? true : nil
        case "here": return mentions.here ? true : nil
        default:
            guard let person = people.values.first(where: { $0.user_name.caseInsensitiveCompare(username) == .orderedSame }),
                  mentions.userIDs.contains(person.id) else { return nil }
            return person.id == user.id
        }
    }

    func didClose(_ route: ChatRoute) {
        if case .channel(let id) = route { conversations[id]?.releaseHistory() }
    }

    func searchSessionExpired() { onExpiredSession?() }

    func conversation(for channel: Channel) -> ConversationStore {
        let channel = applyingDowngradeCheck(channel)
        if let existing = conversations[channel.id] { return existing }
        cancelPrefetch(channel.id)
        let store = ConversationStore(channel: channel, client: client, userID: user.id) { [weak self] in
            self?.joinedChannelIDs.contains(channel.id) == true
        }
        store.forwardedMessages = forwardedMessages
        store.e2ee = e2ee
        store.isDowngraded = { [weak self] in self?.downgradedChannelIDs.contains(channel.id) == true }
        store.displayName = { [weak self] id in self?.people[id]?.name ?? "不明なユーザー" }
        store.userIDForName = { [weak self] name in
            // メンバー追加直後は、候補に出ていても共有のユーザー一覧にはまだ届いていない。
            guard let self else { return nil }
            return self.channelMembers[channel.id]?.first(where: { $0.user_name == name })?.id
                ?? self.people.values.first(where: { $0.user_name == name })?.id
        }
        store.canonicalEmoji = { [weak self] value in
            self?.emojiCatalog.canonical(value) ?? ReactionEmoji.key(value)
        }
        store.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        store.onAccessRevoked = { [weak self] in self?.videoPlayback.stop(in: channel.id) }
        store.onRead = { [weak self] in
            guard let self else { return }
            channelDirectory.didRead(channel.id)
        }
        store.onReactionAdded = { [weak self] emoji in self?.recentEmojis.record(emoji) }
        conversations[channel.id] = store
        return store
    }

    func forgetEmojiCatalog() { emojiCatalog.forgetEmojiCatalog() }

    func loadEmojis(force: Bool = false) async { await emojiCatalog.send(action: .load(force: force)) }

    func emoji(for key: String) -> WorkspaceEmoji? { emojiCatalog.emoji(for: key) }

    func loadKitchenEmojis(_ codes: Set<String>) async { await emojiCatalog.send(action: .loadKitchen(codes)) }

    func emojiImageURL(for key: String, message: Message?) -> URL? {
        // ホームでは投稿に添付された絵文字だけを表示し、同名のワークスペースのスタンプを混ぜない。
        if let message, message.id.hasPrefix("home-") {
            guard key.hasPrefix(":"), key.hasSuffix(":"), key.count > 2 else { return nil }
            let name = String(key.dropFirst().dropLast())
            return message.display_data?.emojis[name]?.imageURL(relativeTo: client.serverURL)
        }
        return emojiCatalog.presentation(for: key, embedded: message?.display_data?.emojis)?.url
    }

    func emojiLabel(for key: String, message: Message?) -> String {
        if message?.id.hasPrefix("home-") == true { return key }
        return emojiCatalog.presentation(for: key, embedded: message?.display_data?.emojis)?.label ?? key
    }

    func knownEmojiCodes(in message: Message) -> Set<String> {
        let codes = MessageContent.emojiCandidates(in: message.content)
        if message.id.hasPrefix("home-") {
            return Set(codes.filter { emojiImageURL(for: $0, message: message) != nil })
        }
        return emojiCatalog.knownCodes(codes, embedded: message.display_data?.emojis)
    }

    func emojiAccount(named username: String) -> EmojiAccount? { emojiCatalog.emojiAccount(named: username) }

    func loadEmojiAccounts() async { await emojiCatalog.send(action: .loadAccounts) }

    /// 画面遷移を行わずに、サーバーから受け取ったチャンネルの暗号化状態と既存 `ConversationStore` を即時反映する。
    /// ショートカットの送信・下書きが暗号化 DM を検知して早期終了する場合も、開いている平文会話からの送信を防ぐ。
    @discardableResult
    func syncObservedChannel(_ channel: Channel) -> Channel {
        channelDirectory.syncObservedChannel(channel)
    }

    func observeChannelEncryption(_ id: String) {
        guard active else { return }
        // 検索から開く処理が自分自身を中断する前に、表示中の会話から平文で送れないようにする。
        if var channel = conversations[id]?.channel ?? channels.first(where: { $0.id == id }) {
            channel.encrypted = true
            channel.encryptionIsLocalOverride = false
            syncObservedChannel(channel)
        }
        search.excludeEncryptedChannel(id)
    }

    func addAndOpen(_ channel: Channel, joined: Bool = true, members: [String]? = nil) {
        guard active else { return }
        remember(channel, joined: joined, members: members)
        navigation.send(action: .openConversation(channelID: channel.id, directMessage: channel.is_dm))
    }

    private func remember(_ channel: Channel, joined: Bool, members: [String]? = nil) {
        destinationGeneration = UUID()
        channelDirectory.remember(channel, joined: joined)
        if let members { groupMembers[channel.id] = members }
    }

    func updateChannel(_ channel: Channel, name: String, description: String) async throws {
        try await channelDirectory.send(mutation: .update(channel, name: name, description: description))
    }

    func joinChannel(_ channel: Channel) async throws {
        try await channelDirectory.send(mutation: .join(channel))
    }

    func archiveChannel(_ channel: Channel) async throws {
        try await channelDirectory.send(mutation: .archive(channel))
    }

    func unarchiveChannel(_ channel: Channel) async throws {
        try await channelDirectory.send(mutation: .unarchive(channel))
    }

    func leaveChannel(_ channel: Channel) async throws {
        try await channelDirectory.send(mutation: .leave(channel))
    }

    func changeChannelMember(_ channel: Channel, person: Person, adding: Bool) async throws {
        try await channelDirectory.send(mutation: .changeMember(channel, person: person, adding: adding))
    }

    func openThread(_ parentID: String, in store: ConversationStore, focusComposer: Bool) {
        guard active, path.last == .channel(store.channel.id), !store.blocked,
              store.message(id: parentID) != nil else { return }
        destinationGeneration = UUID()
        navigation.send(action: .openThread(parentID: parentID, focusComposer: focusComposer))
    }

    func closeThread(_ route: ChatRoute) {
        guard case .thread = route, path.last == route else { return }
        navigation.send(action: .goBack)
    }

    func openListedThread(_ parentID: String, in channel: Channel) {
        guard active, selectedTab == .channels, joinedChannelIDs.contains(channel.id),
              !channel.is_dm else { return }
        let store = conversation(for: channel)
        guard !store.blocked else { report(ZooError.rejected(403, "この会話を閲覧できません。")); return }
        destinationGeneration = UUID()
        store.prepareForThread(parentID)
        navigation.send(action: .openConversation(channelID: channel.id, directMessage: false, parentID: parentID))
    }

    /// 投稿・検索結果に埋め込まれた作者の avatar_url は、標準 App（zoobot）の同梱アイコンだと相対パスなので、
    /// 接続先のサーバーを補う（共有ユーザー一覧は NativeChatClient が補う）。
    func resolvedAuthor(_ person: Person?) -> Person? { person?.resolved(relativeTo: client.serverURL) }
    func avatarURL(_ raw: String?) -> URL? { DisplayEmoji.assetURL(raw, relativeTo: client.serverURL) }

    func resolveAuthors(in messages: [Message]) async {
        // 一覧 API に含まれない bot も、個別 API の閲覧権限を確認して補完する。
        // 投稿に含まれる作者情報（display_data.author）で足りる人は取得しない。
        let embedded = Set(messages.compactMap { $0.display_data?.author != nil ? $0.user_id : nil })
        let ids = Set(messages.map(\.user_id)).subtracting(people.keys).subtracting(embedded)
        for id in ids.sorted() {
            guard active, !Task.isCancelled else { return }
            do {
                let person = try await client.person(id: id)
                try Task.checkCancellation()
                guard active else { return }
                if people[id] == nil {
                    people[id] = person
                    resolvedAuthors[id] = person
                }
            } catch {
                if case ZooError.expiredSession = error { report(error); return }
            }
        }
    }

    func open(_ target: PushDestination) async -> Bool {
        guard active, target.userID.lowercased() == user.id.lowercased() else { return false }
        return await openMessage(channelID: target.channelID, messageID: target.messageID)
    }

    func openInboxMessage(channelID: String, messageID: String?) async -> Bool {
        guard selectedTab == .notifications else { return false }
        return await openMessage(channelID: channelID, messageID: messageID, requiredVisit: tabVisit)
    }

    func openMessage(channelID: String, messageID: String?, threadID: String? = nil, requiredVisit: UUID? = nil) async -> Bool {
        guard let target = await prepareMessage(channelID: channelID, messageID: messageID, threadID: threadID,
                                                requiredVisit: requiredVisit, fromSearch: false) else { return false }
        navigation.send(action: .openConversation(channelID: target.channelID, directMessage: target.directMessage,
                                                  parentID: threadID ?? target.loadedParentID))
        return true
    }

    func prepareSearchResult(_ destination: SearchDestination, visit: UUID) async -> MessageTarget? {
        await prepareMessage(channelID: destination.channelID, messageID: destination.messageID,
                             threadID: destination.parentID, requiredVisit: visit, fromSearch: true)
    }

    private func prepareMessage(channelID: String, messageID: String?, threadID: String?,
                                requiredVisit: UUID?, fromSearch: Bool) async -> MessageTarget? {
        guard active else { return nil }
        let epoch = UUID()
        destinationGeneration = epoch
        do {
            let incoming = try await client.channel(id: channelID)
            try Task.checkCancellation()
            guard active, destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit,
                  incoming.id.caseInsensitiveCompare(channelID) == .orderedSame else { return nil }
            let channel = reconcileChannel(incoming)
            guard channel.deleted_at == nil else { return nil }
            if fromSearch, channel.encrypted == true {
                syncObservedChannel(channel)
                search.excludeEncryptedChannel(channel.id)
                return nil
            }
            let store = conversation(for: channel)
            store.update(channel)
            if fromSearch && store.blocked { throw ZooError.rejected(403, "この会話を閲覧できません。") }
            // 未取得の親を準備すると移動先が消えるため、返信へのフォーカスはその後で設定する。
            if let threadID { store.prepareForThread(threadID) }
            store.focusedMessageID = messageID
            remember(channel, joined: false)
            return MessageTarget(channelID: channel.id, directMessage: channel.is_dm,
                                 loadedParentID: store.blocked ? nil : store.focusedThreadID)
        } catch {
            if destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit { report(error) }
            return nil
        }
    }

    func isChannelAccessCurrent(_ id: String?, since generations: [String: UUID]) -> Bool {
        guard active else { return false }
        guard let id else { return channelRevocationGenerations == generations }
        return channelRevocationGenerations[id] == generations[id]
    }

    func revokeChannel(_ id: String, retaining channel: Channel? = nil) {
        guard active else { return }
        if #available(iOS 27.0, *) { ZooSentMessageStore.shared.revokeChannel(id, in: self) }
        channelDirectory.revokeChannel(id, retaining: channel)
        forwardedMessages.invalidate()
        destinationGeneration = UUID()
        conversations.removeValue(forKey: id)?.shutdown()
        navigation.revokeChannel(id)
        groupMembers[id] = nil
        inbox.revokeChannel(id)
        threads.revokeChannel(id)
        search.revokeChannel(id)
        videoPlayback.stop(in: id)
        if channel == nil {
            calls.revokeChannel(id)
            systemCalls?.revokeChannel(id)
        } else { calls.authorizeChannel(id) }
        switch presentedSheet {
        case .channelDetails(let channel) where channel.id == id: presentedSheet = nil
        case .messageActions(let sheet) where sheet.store.channel.id == id: presentedSheet = nil
        default: break
        }
        if attachmentPickerTarget?.store.channel.id == id {
            attachmentPickerTarget = nil
            showingPhotos = false
            showingFiles = false
        }
        if composerFocusRequest?.channelID == id { composerFocusRequest = nil }
    }

    func report(_ error: Error) {
        guard active, !Task.isCancelled, !(error is CancellationError), !(error is SyncInvalidation) else { return }
        if case ZooError.expiredSession = error { onExpiredSession?() }
        else { self.error = error.localizedDescription }
    }

    func shutdown() {
        active = false
        appSurfaces.shutdown()
        if #available(iOS 27.0, *) { ZooSentMessageStore.shared.clear(in: self) }
        destinationGeneration = UUID()
        channelDirectory.shutdown()
        conversations.values.forEach { $0.shutdown() }
        conversations.removeAll()
        if let e2ee { Task { await e2ee.stop() } }
        e2ee = nil
        videoPlayback.stop()
        images.close()
        linkPreviews.close()
        linkPreviewMeasurements.clear()
        linkedMessages.close()
        forwardedMessages.close()
        calls.shutdown()
        inbox.shutdown()
        home.shutdown()
        homeLive.close()
        themeTopics = []; hasFetchedThemeTopics = false
        themeTopicsTask?.task.cancel(); themeTopicsTask = nil; themeTopicsReloadPending = false
        channelNotifications.shutdown()
        notificationKeywords.shutdown()
        threads.shutdown()
        core.shutdown()
        people = [:]
        peopleInFlight?.cancel(); peopleInFlight = nil
        prefetchTasks.values.forEach { $0.cancel() }; prefetchTasks = [:]; prefetchedChannelIDs = []
        resolvedAuthors = [:]
        emojiCatalog.shutdown()
        groupMembers = [:]
        profile.shutdown()
        presentedSheet = nil
        attachmentPickerTarget = nil
        showingPhotos = false
        showingFiles = false
        composerFocusRequest = nil
    }
}
