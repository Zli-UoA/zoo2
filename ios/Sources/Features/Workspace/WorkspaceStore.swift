import Foundation
import Observation

enum WorkspaceTab: Hashable {
    case home, channels, directMessages, notifications, search, profile
}

enum WorkspaceSheet: Identifiable {
    case createChannel, createDirectMessage, browseChannels, profile, encryption, verification
    case draftDirectMessage(String)
    case channelDetails(Channel)
    case messageActions(MessageActionSheet)
    /// アプリのモーダル（`AppSurfaces`）。
    case appModal(String)
    /// 本人のステータスの編集。開いた時点の値と版（`base_rev`）を持つ。iPad の画面幅の切り替えでも、入力と保存中の要求を保つため、
    /// プロフィール画面ではなくルートのシートで開く。
    case userStatus(current: UserStatus?, baseRev: Int64?)
    /// 元旦のおみくじ。
    case omikuji(OmikujiPresentation)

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
        case .userStatus: "user-status"
        case .omikuji: "omikuji"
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

enum ChatRoute: Hashable {
    case channel(String)
    case thread(channelID: String, parentID: String, focusComposer: Bool)

    var channelID: String {
        switch self {
        case .channel(let id), .thread(let id, _, _): id
        }
    }
}

@Observable @MainActor
final class WorkspaceStore {
    private(set) var user: Person
    let client: any ChatClient
    let inbox: InboxStore
    /// ホーム（ActivityPub）のタイムライン。`/api/home/live` の接続は通知と共有する（`homeLive`）。
    let home: HomeStore
    let homeLive: HomeLiveHub
    let channelNotifications: ChannelNotifications
    let notificationKeywords: NotificationKeywords
    let threads: ChannelThreads
    let search: GlobalSearchStore
    let appSurfaces: AppSurfaces
    /// 在席と通知の一時停止（アカウントごとに 1 つ）。
    let presence: PresenceStore
    /// 本人のタイムゾーンの設定と、端末のタイムゾーンの自動送信（アカウントごとに 1 つ）。
    let timeZone: TimeZoneStore
    let calls: CallStore
    @ObservationIgnored weak var systemCalls: SystemCallController?
    let videoPlayback = AttachmentVideoPlayback()
    let images: RemoteImageStore
    let linkPreviews: LinkPreviewStore
    let linkPreviewMeasurements = LinkPreviewMeasurements()
    let linkedMessages: LinkedMessages
    let forwardedMessages: ForwardedMessages
    let recentEmojis: RecentEmojiStore
    /// おみくじを最後に自動で開いた年を、アカウントごとに端末へ保存する。
    @ObservationIgnored private let omikujiDefaults: UserDefaults?
    /// 現在おみくじを開ける日（元日）の年。日付が変わると checkOmikuji で更新する。
    private(set) var omikujiYear: Int?
    #if DEBUG
    var pendingCapture: String?
    var captureZapCatalog = false
    var captureNotificationKeywords = false
    /// 撮影で、プロフィールからステータスの編集を開く（`25-status-editor`）。
    var captureStatusEditor = false
    /// 撮影で、チャンネル詳細からステータスのあるメンバーの詳細を開く（`24-member-status`）。
    var captureMemberStatus = false
    /// 撮影で、チャンネル詳細からカトマンズ（UTC+05:45）のメンバーの詳細を開く（`30-member-local-time`）。
    var captureMemberLocalTime = false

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
             "10-attachment-size", "12-blocked-attachment", "13-encrypted-video", "23-warm-mention", "24-member-status",
             "26-presence-lamps", "30-member-local-time":
            guard let channel = channels.first(where: { $0.id == PreviewChatClient.channelID }) else { return }
            selectedTab = .channels
            channelPath = [.channel(channel.id)]
            if ["04-channel-details", "24-member-status", "26-presence-lamps", "30-member-local-time"].contains(screen) {
                presentedSheet = .channelDetails(channel)
            }
            if screen == "24-member-status" { captureMemberStatus = true }
            if screen == "30-member-local-time" { captureMemberLocalTime = true }
        case "05-direct-messages": selectedTab = .directMessages
        case "06-notifications": selectedTab = .notifications
        case "07-profile": selectedTab = .profile
        case "25-status-editor":
            selectedTab = .profile
            captureStatusEditor = true
        case "27-presence-menu":
            selectedTab = .profile
            // 通知を止めた状態の本人メニュー。期限は撮影日によらない遠い将来の固定の日時（2099-01-01T05:30:00Z）。
            // 保存は本人のプロフィールを読んだ後にだけ送るので、先に読む。
            Task {
                await loadOwnProfile()
                _ = await presence.pauseNotifications(until: Date(timeIntervalSince1970: 4_070_928_600))
            }
        case "09-zap-catalog":
            selectedTab = .profile
            captureZapCatalog = true
        case "22-keyword-notifications":
            selectedTab = .profile
            profileSettingsShown = true
            captureNotificationKeywords = true
        case "08-settings", "28-time-zone-settings", "29-time-zone-manual":
            selectedTab = .profile
            profileSettingsShown = true
        case "15-pdf-navigation":
            // 会話と同じ画面を開く。PDF の全画面表示はテストが開く。
            pendingCapture = "02-conversation"
            openCaptureScreen()
        case "16-encrypt-dm-confirm":
            selectedTab = .directMessages
            presentedSheet = .createDirectMessage
        case "24-omikuji":
            selectedTab = .channels
            omikujiYear = 2027
            presentedSheet = .omikuji(
                OmikujiPresentation(year: 2027, rank: Omikuji.rank(userID: user.id, year: 2027))
            )
        default: preconditionFailure("Unknown capture screen: \(screen)")
        }
    }
    #endif

    /// 元日の最初の起動で、その年にまだ見ていなければおみくじを開く。
    /// 別のシートが開いている間は開かず、そのシートを閉じたあとに確かめ直す。
    func checkOmikuji(now: Date = Date(), timeZone: TimeZone = .current) {
        let year = Omikuji.newYear(for: now, timeZone: timeZone)
        omikujiYear = year
        guard let year else {
            if case .omikuji = presentedSheet { presentedSheet = nil }
            return
        }
        guard presentedSheet == nil, let defaults = omikujiDefaults else { return }
        let key = Omikuji.seenKey(server: client.serverURL, userID: user.id)
        if defaults.string(forKey: key) == String(year) { return }
        defaults.set(String(year), forKey: key)
        presentedSheet = .omikuji(
            OmikujiPresentation(year: year, rank: Omikuji.rank(userID: user.id, year: year))
        )
    }

    /// ヘッダーのボタンから開く。元日なら何度でも開ける。
    func openOmikuji(now: Date = Date(), timeZone: TimeZone = .current) {
        guard let year = Omikuji.newYear(for: now, timeZone: timeZone), presentedSheet == nil else {
            return
        }
        omikujiYear = year
        if let defaults = omikujiDefaults {
            let key = Omikuji.seenKey(server: client.serverURL, userID: user.id)
            defaults.set(String(year), forKey: key)
        }
        presentedSheet = .omikuji(
            OmikujiPresentation(year: year, rank: Omikuji.rank(userID: user.id, year: year))
        )
    }

    private(set) var channels: [Channel] = []
    private(set) var people: [String: Person] = [:]
    /// 全ユーザー。DM 作成など全員が必要な画面が `loadDirectory()` で遅延取得する。
    private(set) var directory: [String: Person]?
    private var directoryTask: Task<Void, Never>?
    /// 全件名簿の取得に失敗した（共有ユーザーだけを表示している）。画面から再取得できる。
    private(set) var directoryFailed = false
    private var sessionToken = UUID()
    private var peopleInFlight: Task<(people: [Person], fresh: Bool), Error>?
    /// 取得の開始順。共有ユーザーと全件名簿のどちらが新しいかは、応答の到着順ではなくこの開始順で決める。
    private var fetchClock = 0
    private var peopleInFlightStamp = 0
    private var peopleAppliedStamp = 0
    private var directoryStamp = 0
    private(set) var peopleDirectoryLoading = false
    /// 直近の全件名簿の取得が、サーバーから最新を確認できたか（保存済みの復元や失敗では偽）。
    private(set) var directoryLastFresh = false
    /// 直近の共有ユーザーの応答で実際に受け取った行（過去に個別取得した作者は含まない）。
    private var lastSharedPeople: [Person] = []
    private var prefetchTasks: [String: Task<Void, Never>] = [:]
    private var prefetchedChannelIDs: Set<String> = []
    /// 開く前に先読みする未読チャンネルの上限（同時実行と、セッション中の試行の両方）。
    static let prefetchLimit = 3
    /// サーバーが平文だと返したが、暗号化チャンネルだったはずのチャンネル（格下げ。送信を止める）。
    private(set) var downgradedChannelIDs = Set<String>()
    @ObservationIgnored var onPeopleChanged: (() -> Void)?
    private(set) var unread: Set<String> = []
    private(set) var markingReadChannelIDs: Set<String> = []
    private(set) var readUpdateError: String?
    private(set) var joinedChannelIDs: Set<String> = []
    private(set) var pinnedChannelIDs: [String] = []
    private(set) var pinsError: String?
    private(set) var updatingPin = false
    private(set) var pinUpdateError: String?
    private var pinsVersion: Int64?
    /// サーバーで確定したピンの並び。`pinnedChannelIDs` は、これに応答待ちの操作（`pendingPin`）を重ねたもの。
    @ObservationIgnored private var confirmedPinIDs: [String] = []
    /// 応答待ちのピン留め・解除。応答を待たずに一覧へ反映し、応答（成功・失敗とも）で外す。
    @ObservationIgnored private var pendingPin: (id: String, pinned: Bool)?
    private var hasLoadedPins = false
    /// テーマトピック（チャンネルのカテゴリ）。取得に失敗しても、最後に分かった一覧を使い続ける。
    private(set) var themeTopics: [ThemeTopic] = []
    private var hasFetchedThemeTopics = false
    /// 進行中の取得。呼び出し元（前面復帰の `.task` など）が取り消されても、取得そのものは続けて結果を反映する。
    @ObservationIgnored private var themeTopicsTask: (id: UUID, task: Task<Void, Never>)?
    /// 取得中に届いた要求。完了後に 1 回だけ取り直す（取得前に始まった管理者の変更を取りこぼさない）。
    @ObservationIgnored private var themeTopicsReloadPending = false
    let themeTopicFolders: ThemeTopicFolderState
    private(set) var channelMembers: [String: [Person]] = [:]
    private(set) var memberErrors: [String: String] = [:]
    private var memberRequests: [String: Task<Void, Never>] = [:]
    private var memberRevisions: [String: UUID] = [:]
    private var groupMembers: [String: [String]] = [:]
    private(set) var emojis: [WorkspaceEmoji] = []
    private(set) var emojiError: String?
    private var emojisByKey: [String: WorkspaceEmoji] = [:]
    private var kitchenImages: [String: URL] = [:]
    private var emojiGeneration = UUID()
    @ObservationIgnored private var emojiTask: Task<Void, Never>?
    private(set) var emojiAccounts: [EmojiAccount] = []
    private(set) var emojiAccountError: String?
    private var accountsByName: [String: EmojiAccount] = [:]
    private var accountGeneration = UUID()
    @ObservationIgnored private var emojiAccountsTask: Task<Void, Never>?
    /// アカウントの絵文字の一覧を、このセッションで取得できたか（空の一覧を含む）。
    @ObservationIgnored private var emojiAccountsLoaded = false
    private(set) var loading = false
    private var refreshAfterLeavePending = false
    /// 更新中に押された名簿の再読み込み。進行中の更新が終わったら、もう 1 回更新する（`retryPeopleSync`）。
    @ObservationIgnored private var peopleRetryPending = false
    private(set) var hasLoaded = false
    var pinsReady: Bool { hasLoadedPins || pinsError != nil }
    var directoryReady: Bool { hasLoaded && pinsReady }
    var directoryLoading: Bool { !directoryReady && (loading || error == nil) }
    private(set) var updatingChannels: Set<String> = []
    private var channelWrites: [String: Channel] = [:]
    var error: String?
    var selectedTab: WorkspaceTab = .channels {
        didSet {
            // iPhone には DM とプロフィールのタブがない。DM はチャンネルの一覧で、プロフィールは開いていたタブの上で開く。
            if compactNavigation, selectedTab == .profile {
                selectedTab = [.profile, .directMessages].contains(oldValue) ? .channels : oldValue
                profileTab = selectedTab
            } else if compactNavigation, selectedTab == .directMessages {
                selectedTab = .channels
            }
            if oldValue != selectedTab { tabVisit = UUID() }
        }
    }
    /// iPhone（タブバー）の並び。タブは 5 つまでなので、Android と同じく DM をチャンネルの一覧にまとめ、
    /// プロフィールはタブから外して右上のアイコンから開く。iPad のサイドバーは従来どおり。
    var compactNavigation = false {
        didSet {
            guard compactNavigation != oldValue else { return }
            let settings = profileSettingsShown
            if compactNavigation {
                // iPad の幅から iPhone の幅へ: DM とプロフィールのタブの表示を、チャンネルのタブへ移す。
                if selectedTab == .profile {
                    channelPath = []
                    selectedTab = .channels
                    profileTab = .channels
                    profileSettingsShown = settings
                } else if selectedTab == .directMessages {
                    if !dmPath.isEmpty { channelPath = dmPath }
                    selectedTab = .channels
                }
                dmPath = []
            } else {
                // iPhone の幅から iPad の幅へ: チャンネルのタブで開いていた DM は、DM の項目へ移す
                // （iPad では DM をチャンネルの項目で開かないため、そのままでは返信などの遷移が DM の項目に積まれる）。
                if profileTab != .channels, let first = channelPath.first,
                   channels.first(where: { $0.id == first.channelID })?.is_dm == true {
                    dmPath = channelPath
                    channelPath = []
                    if selectedTab == .channels { selectedTab = .directMessages }
                }
                if let tab = profileTab {
                    // 表示中のタブに重ねていたプロフィールだけを、プロフィールの項目で開き直す。
                    // 別のタブに残していたものは閉じる（幅を広げただけで見ていたタブから移らない）。
                    profileTab = nil
                    if tab == selectedTab {
                        selectedTab = .profile
                        profileSettingsShown = settings
                    }
                }
            }
        }
    }
    /// iPhone でプロフィールを開いているタブ（そのタブの画面の上に重ねる）。
    var profileTab: WorkspaceTab? {
        // 別のタブで開き直したら、プロフィールから始める（前の設定の表示を引き継がない）。
        didSet {
            guard profileTab != oldValue else { return }
            profileSettingsShown = false
            // プロフィールを開いたら、待っている会話の取得が遅れて届いてもチャンネルの画面へ切り替えない（タブを移るときと同じ）。
            if profileTab != nil { tabVisit = UUID() }
        }
    }
    /// プロフィールから開いた設定。
    var profileSettingsShown = false

    /// DM を DM のタブで開くか（iPad）、チャンネルのタブで開くか（iPhone）。
    private func opensInDirectMessages(_ channel: Channel) -> Bool { channel.is_dm && !compactNavigation }
    @ObservationIgnored private var tabVisit = UUID()
    var channelPath: [ChatRoute] = [] {
        didSet {
            // 通知・検索などから会話を開いたら、チャンネルのタブに重ねていたプロフィールを閉じる。
            if channelPath != oldValue, profileTab == .channels { profileTab = nil }
            if let channelID = channelPath.first?.channelID { lastChannelID = channelID }
            releaseClosedConversations(oldValue)
        }
    }
    var dmPath: [ChatRoute] = [] {
        didSet { releaseClosedConversations(oldValue) }
    }
    var publicProfile: PublicProfile?
    var profileLoadRequest: UUID?
    var profileLoadError: String?
    var presentedSheet: WorkspaceSheet?
    /// おみくじのシートを開いているか。背後の通知を自動で既読にしないために使う。
    var omikujiPresented: Bool {
        if case .omikuji = presentedSheet { return true }
        return false
    }
    var attachmentPickerTarget: AttachmentPickerTarget?
    var showingPhotos = false
    var showingFiles = false
    var composerFocusRequest: ComposerFocusRequest?
    private var lastChannelID: String?

    var resumableChannel: Channel? {
        guard active, selectedTab == .channels, channelPath.isEmpty, let lastChannelID,
              conversations[lastChannelID]?.blocked != true else { return nil }
        return channels.first { $0.id == lastChannelID && !$0.is_dm && $0.deleted_at == nil && $0.archive_at == nil }
    }

    func reopenLastChannel() {
        guard let channel = resumableChannel else { return }
        channelPath = [.channel(channel.id)]
    }

    var path: [ChatRoute] {
        switch selectedTab {
        case .channels: channelPath
        case .directMessages: dmPath
        case .home, .search, .notifications, .profile: []
        }
    }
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
    private var channelGeneration = UUID()
    private var revocationGeneration = UUID()
    private(set) var channelRevocationGenerations: [String: UUID] = [:]
    private var resolvedAuthors: [String: Person] = [:]
    @ObservationIgnored private var readStateRevision = UUID()
    @ObservationIgnored private var readListRevision = UUID()
    @ObservationIgnored private var archivedIDsAtLastReadList: Set<String> = []
    @ObservationIgnored private var channelReadRevisions: [String: UUID] = [:]

    init(client: any ChatClient, user: Person, recentEmojiDefaults: UserDefaults? = .standard, calls: CallStore? = nil,
         linkPreviewSync: SyncSession? = nil, imageDisk: RemoteImageDiskCache = .shared, imageSession: URLSession? = nil) {
        self.client = client
        self.linkPreviews = LinkPreviewStore(server: client.serverURL, sync: linkPreviewSync)
        self.linkedMessages = LinkedMessages(client: client)
        self.forwardedMessages = ForwardedMessages(resolve: client.resolveForwards)
        self.user = user
        omikujiDefaults = recentEmojiDefaults
        images = RemoteImageStore(namespace: client.serverURL + "|" + user.id, disk: imageDisk, session: imageSession)
        self.calls = calls ?? CallStore(client: client, userID: user.id)
        recentEmojis = RecentEmojiStore(server: client.serverURL, userID: user.id, defaults: recentEmojiDefaults)
        themeTopicFolders = ThemeTopicFolderState(server: client.serverURL, userID: user.id, defaults: recentEmojiDefaults)
        // 端末に保存するのは本番（標準の UserDefaults）だけ。テストの注入先では保存しない。
        emojiCatalogStore = recentEmojiDefaults === UserDefaults.standard
            ? EmojiCatalogStore(server: client.serverURL, userID: user.id) : nil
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
        search = GlobalSearchStore(client: client)
        appSurfaces = AppSurfaces(client: client)
        presence = PresenceStore(client: client, userID: user.id)
        timeZone = TimeZoneStore(client: client, server: client.serverURL, userID: user.id, defaults: recentEmojiDefaults)
        self.calls.onWillStart = { [weak self] in self?.videoPlayback.stop() }
        self.calls.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        inbox.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        home.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        channelNotifications.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        notificationKeywords.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        threads.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        search.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        appSurfaces.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        presence.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        timeZone.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        timeZone.onSuperseded = { [weak self] in self?.rereadOwnProfile() }
        timeZone.onSaved = { [weak self] profile in self?.receiveTimeZoneSaveAnswer(profile) }
        // 在席・通知の一時停止の保存も `profile_rev` で競合を判定する（`base_rev` は表示している設定の版）。
        // 在席・通知の一時停止の保存の応答は、受け入れた本人の行より版が新しいときだけステータスもそろえる（同じ版なら名簿を優先し、
        // 版のない旧 API の応答では書き戻さない）。
        presence.onProfileSaved = { [weak self] in self?.receiveOwnProfileAnswer($0) }
        presence.onProfileConflict = { [weak self] in self?.adoptOwnProfile($0) }
        // 本人のプロフィールの保存が重なったら、タイムゾーンは全部の応答の後に読み直した値を使う。
        presence.onSaving = { [weak self] started in
            if started { self?.ownProfileSaveStarted() } else { self?.ownProfileSaveEnded() }
        }
    }

    /// 本人のプロフィールの保存（ステータス・在席・通知の一時停止）を送る。応答を渡した後に `ownProfileSaveEnded` を呼ぶ。
    func ownProfileSaveStarted() {
        guard active else { return }
        timeZone.saveStarted()
    }

    func ownProfileSaveEnded() {
        timeZone.saveEnded()
    }

    /// ステータスの期限を判定する時刻。名簿にある最も近い期限と前面復帰でだけ進める（画面ごとにタイマーを持たない）。
    private(set) var statusNow = Date()
    @ObservationIgnored private var statusClockTask: Task<Void, Never>?
    @ObservationIgnored private var statusClockTarget: Date?

    /// 表示中の画面が名簿の外から持つ行（メンバー一覧・メンバー詳細）のうち、期限つきのステータスがある行。
    /// 表示している間だけ共有タイマーに含め（`showStatusRows`）、閉じたら外す（`hideStatusRows`）。
    /// 閉じた一覧の保持中の行（`channelMembers` のキャッシュ）は数えない。
    @ObservationIgnored private var shownStatusRows: [UUID: [Person]] = [:]

    /// `rows` を表示している間、名簿から読めない行の期限を共有タイマーに含める。同じ `id` で呼ぶと置き換える。
    func showStatusRows(_ rows: [Person], id: UUID) {
        let expiring = rows.filter { (!$0.status_text.isEmpty || !$0.status_emoji.isEmpty) && $0.statusExpiresAt != nil }
        if expiring.isEmpty {
            hideStatusRows(id: id)
            return
        }
        guard shownStatusRows[id] != expiring else { return }
        shownStatusRows[id] = expiring
        scheduleStatusClock()
    }

    func hideStatusRows(id: UUID) {
        guard shownStatusRows.removeValue(forKey: id) != nil else { return }
        scheduleStatusClock()
    }

    /// このセッションで、共有ユーザーをサーバーから受け取ったか（名簿の初回の同期）。それまでは名簿にいない人を個別に読まない。
    private(set) var peopleSynced = false
    /// 名簿の初回の同期に失敗したか（共有ユーザーの取得・その前の一覧の同期の失敗、保存済みの名簿しか読めなかった）。
    /// 同期できるまで、名簿にいない人のメンバー詳細が再読み込みを示す。
    private(set) var peopleSyncFailed = false
    /// `people` のうち、共有ユーザー（名簿 Shape・保存済みの名簿）の行の id。`people` には、ステータスを返さない
    /// `GET /api/users/{id}` で補った投稿の作者の行も入るので、ステータスの表示と取得の要否にはこちらを使う。
    @ObservationIgnored private var sharedPeopleIDs: Set<String> = []
    /// 表示中のメンバー詳細が `GET /api/users/{id}/profile` で読んだ相手のプロフィール。名簿にいない人はステータスに、
    /// すべての人はタイムゾーン（名簿にない）に使う。閉じたら捨てる（永続キャッシュしない）。
    private(set) var memberProfiles: [String: MemberProfile] = [:]
    /// 相手のプロフィールを読めなかった人。名簿にいない人のメンバー詳細はステータスの欄に、名簿にいる人は現地時刻の欄に再読み込みを示す。
    private(set) var memberProfileFailed: Set<String> = []
    @ObservationIgnored private var memberProfileTasks: [String: Task<Void, Never>] = [:]
    /// 名簿にいる間に読み始めた相手のプロフィール。名簿から外れたら（最後の共通チャンネルを離れた。ゲストは閲覧できなくなる）、
    /// 読んだ値も取得中の応答も捨て、名簿にいない相手として読み直す（閲覧できなければ失敗と示す）。
    @ObservationIgnored private var memberProfileInRoster: Set<String> = []
    /// 共有名簿から外れた相手（詳細を開いているかによらない）。全件名簿は取り直すまで古いので、その行で名簿にいるとみなさず、
    /// ステータスも現地時刻も読み直したプロフィールだけで示す（共有名簿に戻るか、取り直した全件名簿にいるまで）。
    private(set) var memberLeftRoster: Set<String> = []
    /// 前回の名簿の変化の時点の共有ユーザー。共有名簿から外れた相手を見つけるのに使う。
    @ObservationIgnored private var lastSharedPeopleIDs: Set<String> = []
    /// 今メンバー詳細を開いている相手。名簿から外れたときの読み直しは、この相手だけにする。
    @ObservationIgnored private var memberProfileOpen: Set<String> = []

    /// 全件名簿の行。詳細を開いている間に共有名簿から外れた相手は、古い全件名簿の行を使わない。
    private func directoryRow(_ id: String) -> Person? {
        memberLeftRoster.contains(id) ? nil : directory?[id]
    }

    /// 共有ユーザーの行（投稿の作者として補った行は含めない）。本人の行は、名簿にいなくても受け取った値を置くので含める。
    func sharedPerson(_ id: String) -> Person? {
        guard sharedPeopleIDs.contains(id) || id == user.id else { return nil }
        return people[id]
    }

    /// 画面が名簿の外から持つ行のステータスが分かるか。個別に取得したメンバーや投稿の作者の行（`GET /api/users/:id`）は
    /// ステータスを持たないので、名簿（共有ユーザー・全件名簿）か、名簿にいない人のプロフィールで分かるまでは「未設定」と区別する。
    enum MemberStatusLoad: Equatable { case known, loading, failed }
    func memberStatusLoad(_ row: Person) -> MemberStatusLoad {
        if sharedPerson(row.id) != nil || directoryRow(row.id) != nil || memberProfiles[row.id] != nil { return .known }
        if !peopleSynced { return peopleSyncFailed ? .failed : .loading }
        return memberProfileFailed.contains(row.id) ? .failed : .loading
    }

    /// メンバー詳細が、相手のプロフィールを読む必要があるか。名簿にいる人は、名簿にないタイムゾーンのために開いたときに読む
    /// （ステータスは名簿の値を使う）。名簿にいない人は、名簿の初回の同期の後に読む（起動直後に、行が届いていないだけの人を読まない）。
    /// 本人は読まない（タイムゾーンは本人のプロフィールの値を使う）。表示中に名簿から外れたときや、同期が後から終わったときも
    /// 読むよう、詳細の取得のキーにする。読んだ後と失敗の後は、再読み込みまで読まない。
    func memberNeedsProfile(_ row: Person) -> Bool {
        memberNeedsProfile(id: row.id)
    }

    private func memberNeedsProfile(id: String) -> Bool {
        // 本人の行は、名簿にいなくても本人のプロフィールから置く（`sharedPerson`）。
        if id == user.id { return false }
        guard memberProfiles[id] == nil, !memberProfileFailed.contains(id) else { return false }
        return inRoster(id) || peopleSynced
    }

    /// メンバー詳細の現地時刻の欄。`known` の `nil` は未設定（欄を出さない）。
    enum MemberTimeZoneLoad: Equatable { case known(String?), loading, failed }

    /// メンバー詳細の現地時刻の欄。本人は本人のプロフィールの設定、ほかの人は開いたときに読んだ値。名簿にいる人は、読むまで
    /// 読み込み中を、失敗したら再読み込みを示す（未設定と区別する）。名簿にいない人の読み込み中と失敗はステータスの欄が示す。
    func memberTimeZoneLoad(_ row: Person) -> MemberTimeZoneLoad {
        if row.id == user.id {
            // 本人の設定を読めていない間（失敗を含む）は、未設定と区別する（旧サーバーでは欄を出さない）。
            switch timeZone.readState {
            case .known: return .known(timeZone.setting?.name)
            case .loading: return .loading
            case .failed: return .failed
            case .unsupported: return .known(nil)
            }
        }
        if let profile = memberProfiles[row.id] { return .known(profile.time_zone) }
        guard sharedPerson(row.id) != nil || directoryRow(row.id) != nil else { return .known(nil) }
        return memberProfileFailed.contains(row.id) ? .failed : .loading
    }

    /// メンバー詳細に出す相手のタイムゾーン（IANA 名）。分からない・未設定は `nil`。
    func memberTimeZone(_ row: Person) -> String? {
        if case .known(let zone) = memberTimeZoneLoad(row) { return zone }
        return nil
    }

    /// メンバー詳細の再読み込み。名簿の初回の同期ができていなければ共有ユーザーの取得をやり直し（同期の後も名簿にいなければ、
    /// 詳細の取得のキーが変わってプロフィールを読む）、同期済みならプロフィールを読み直す。
    func retryMemberStatus(_ row: Person) async {
        guard active else { return }
        if peopleSynced { await loadMemberProfile(row, retry: true); return }
        await retryPeopleSync()
    }

    /// 相手のプロフィールを 1 回読む。同じ人の取得が進行中なら共有する。`retry` は失敗の後の再読み込み。
    func loadMemberProfile(_ row: Person, retry: Bool = false) async {
        await loadMemberProfile(id: row.id, retry: retry)
    }

    private func loadMemberProfile(id: String, retry: Bool = false) async {
        guard active else { return }
        // 本人は相手のプロフィールを読まない。再読み込みは本人のプロフィールを読み直す。
        if id == user.id {
            if retry {
                reloadOwnProfileForSettings()
                await ownStatusTask?.value
            }
            return
        }
        memberProfileOpen.insert(id)
        if retry { memberProfileFailed.remove(id) }
        startMemberProfileLoad(id: id)
        await memberProfileTasks[id]?.value
    }

    /// 相手のプロフィールの取得を、同期的に始める（`memberProfileTasks` に登録し、閉じたら取り消せるようにする）。
    private func startMemberProfileLoad(id: String) {
        guard active, memberNeedsProfile(id: id) else { return }
        if memberProfileTasks[id] == nil {
            // 共有名簿にいる間に読み始めた相手だけを覚える（全件名簿は共有名簿から外れても取り直すまで残る）。
            if sharedPerson(id) != nil { memberProfileInRoster.insert(id) } else { memberProfileInRoster.remove(id) }
            let token = sessionToken
            memberProfileTasks[id] = Task { [weak self] in
                guard let self else { return }
                let result: Result<MemberProfile, any Error>
                do { result = .success(try await client.memberProfile(id: id)) } catch { result = .failure(error) }
                // 閉じて捨てた取得（`forgetMemberProfile`）の結果は使わない。
                guard !Task.isCancelled, active, sessionToken == token else { return }
                memberProfileTasks[id] = nil
                switch result {
                case .success(let profile): memberProfiles[id] = profile
                case .failure(let error):
                    if case ZooError.expiredSession = error { report(error) }
                    memberProfileFailed.insert(id)
                }
                scheduleStatusClock()
            }
        }
    }

    /// メンバー詳細を閉じたら、読んだ値を捨てる（次に開いたときは名簿か、もう一度読んだ値を使う）。
    func forgetMemberProfile(id: String) {
        memberProfileTasks.removeValue(forKey: id)?.cancel()
        memberProfiles[id] = nil
        memberProfileFailed.remove(id)
        memberProfileInRoster.remove(id)
        memberProfileOpen.remove(id)
        // 共有名簿から外れた相手は、閉じても古い全件名簿の行を使わない（共有名簿に戻るか、全件名簿を取り直して確かめるまで）。
    }

    private func inRoster(_ id: String) -> Bool {
        sharedPerson(id) != nil || directoryRow(id) != nil
    }

    /// 名簿にいる間に読み始めた相手が名簿から外れたら、読んだ値と取得中の応答を捨て、名簿にいない相手として読み直す。
    private func rereadProfilesOfLeftMembers() {
        // 共有名簿から外れた相手は、詳細を開いていなくても、古い全件名簿の行を使わない。
        let leftNow = lastSharedPeopleIDs.subtracting(sharedPeopleIDs).subtracting([user.id])
        lastSharedPeopleIDs = sharedPeopleIDs
        if !leftNow.isEmpty { memberLeftRoster.formUnion(leftNow) }
        // 共有名簿に戻った相手は、全件名簿の行も使う。
        let back = memberLeftRoster.filter { sharedPerson($0) != nil }
        if !back.isEmpty {
            memberLeftRoster.subtract(back)
            // 詳細を開いている相手だけ、また外れたらもう一度読み直す（閉じた相手は読まない）。
            memberProfileInRoster.formUnion(back.intersection(memberProfileOpen))
        }
        // 古い全件名簿に残っていても、共有名簿から外れたら読み直す。
        let left = memberProfileInRoster.filter { $0 != user.id && sharedPerson($0) == nil }
        guard active, !left.isEmpty else { return }
        for id in left {
            memberProfileInRoster.remove(id)
            memberLeftRoster.insert(id)
            memberProfileTasks.removeValue(forKey: id)?.cancel()
            memberProfiles[id] = nil
            memberProfileFailed.remove(id)
            startMemberProfileLoad(id: id)
        }
    }

    /// 画面が名簿の外から持つ行（メンバー一覧・メンバー詳細）を表示するときの行。画面と期限の監視は、どちらもこれで決める。
    /// - 共有名簿（Shape で更新され続ける）にいれば、その行（投稿の作者として補った行は、ステータスがないので使わない）。
    /// - 全件名簿にだけいれば、表示名などは持っている行（直前に個別に取得したメンバーの行）を使い、
    ///   ステータスと版だけを全件名簿から補う（開いた後に取り直していない全件名簿の古い表示名で上書きしない）。
    /// - どちらにもいなければ、表示中のメンバー詳細が読んだ相手のプロフィールのステータスで補う。それもなければ、持っている行。
    func statusRow(_ row: Person) -> Person {
        if let shared = sharedPerson(row.id) { return shared }
        if let listed = directoryRow(row.id) {
            var person = row
            person.status_text = listed.status_text
            person.status_emoji = listed.status_emoji
            person.status_expires_at = listed.status_expires_at
            person.profile_rev = listed.profile_rev
            return person
        }
        if let profile = memberProfiles[row.id] { return row.applying(profile) }
        // 共有名簿から外れた相手は、画面が持っている古い行のステータスも、閲覧を確かめるまで示さない。
        guard memberLeftRoster.contains(row.id) else { return row }
        var person = row
        person.status_text = ""
        person.status_emoji = ""
        person.status_expires_at = nil
        return person
    }

    /// 表示中の画面が持つ、名簿の行ではない期限（編集画面の「現在の期限を維持」と、409 で示した今の値の期限）。
    /// 名簿が変わって共有タイマーの対象から外れても、表示している間は期限で描き直せるようにする。
    @ObservationIgnored private var shownStatusDeadlines: [UUID: [Date]] = [:]

    func showStatusDeadlines(_ deadlines: [Date], id: UUID) {
        if deadlines.isEmpty {
            hideStatusDeadlines(id: id)
            return
        }
        guard shownStatusDeadlines[id] != deadlines else { return }
        shownStatusDeadlines[id] = deadlines
        scheduleStatusClock()
    }

    func hideStatusDeadlines(id: UUID) {
        guard shownStatusDeadlines.removeValue(forKey: id) != nil else { return }
        scheduleStatusClock()
    }

    /// 今の時刻でステータスの期限を判定し直す（前面復帰時など）。
    func refreshStatusClock() {
        statusNow = Date()
        statusClockTarget = nil
        scheduleStatusClock()
    }

    /// 名簿で次に切れるステータスの期限に、1 つだけのタイマーを合わせる。
    private func scheduleStatusClock() {
        let now = statusNow
        var next: Date?
        func consider(_ person: Person) {
            guard !person.status_text.isEmpty || !person.status_emoji.isEmpty,
                  let at = person.statusExpiresAt, at > now else { return }
            if next.map({ at < $0 }) ?? true { next = at }
        }
        people.values.forEach(consider)
        directory?.values.forEach(consider)
        // 表示中の画面が名簿の外から持つ行は、画面と同じく `statusRow` で決めた値を数える。
        // 共有名簿にいる人は画面も共有名簿の行を表示し、その期限は上で数えた。
        for rows in shownStatusRows.values {
            for person in rows where sharedPerson(person.id) == nil { consider(statusRow(person)) }
        }
        for at in shownStatusDeadlines.values.joined() where at > now {
            if next.map({ at < $0 }) ?? true { next = at }
        }
        guard active, next != statusClockTarget else { return }
        statusClockTask?.cancel()
        statusClockTarget = next
        guard let target = next else { statusClockTask = nil; return }
        statusClockTask = Task { [weak self] in
            // 期限ちょうどの判定（`date > now`）で取りこぼさないよう、少し遅らせて起こす。
            do { try await Task.sleep(for: .seconds(max(0, target.timeIntervalSinceNow) + 0.05)) } catch { return }
            self?.refreshStatusClock()
        }
    }

    private func peopleChanged() {
        rereadProfilesOfLeftMembers()
        // 古い基準時刻のまま、届いた行の切れた期限を表示しないようにする。
        statusNow = Date()
        scheduleStatusClock()
        onPeopleChanged?()
    }

    /// 本人のステータスの、サーバーで確認した値と、保存したがまだ名簿に届いていない値（全クライアントで共通の規則）。
    /// どの保存が届いたかは、値の比較や取得の順番ではなく、サーバーの版（`profile_rev`）だけで決める。
    /// 共有ユーザーに本人がいない（所属 0 件など）ときも、受け取った値と保存した値を表示し続ける。
    private var ownStatus = OwnStatusTracker()
    /// 本人のステータスを読み込めているか。読み込み中・失敗を「未設定」と区別し、分かるまで編集を開かない。
    enum OwnStatusLoad: Equatable { case loading, failed, known }
    var ownStatusLoad: OwnStatusLoad {
        if ownStatusConfirmed { return .known }
        return ownStatusFailed ? .failed : .loading
    }
    /// このセッションで、サーバーから本人の値（共有ユーザー・全件名簿の本人の行、本人のプロフィール、保存・409 の応答）を受け取ったか。
    /// 保存済みの名簿の行は版がない（更新前のキャッシュ）ことや古いことがあるので表示だけに使い、編集は受け取ってから開く
    /// （開いた時点の版を `base_rev` に送るため）。
    private(set) var ownStatusConfirmed = false
    /// 分かっている本人のプロフィールの最新の版。編集を開いた値の版として、保存の `base_rev` に使う。
    var ownStatusRev: Int64? { ownStatus.rev }
    /// 直近に取得できた共有ユーザーに、本人の行がなかったか（所属 0 件・ゲストなど）。プロフィール画面が本人のプロフィールを読む条件。
    private(set) var ownRowMissing = false
    /// 本人の値が分からないまま、共有ユーザーか本人のプロフィールの取得に失敗したか。プロフィール画面が再試行を出す。
    private(set) var ownStatusFailed = false
    /// 共有ユーザーに本人の行がないときに読む本人のプロフィール。読めたらセッションで読み直さず、進行中は共有する。
    @ObservationIgnored private var ownStatusTask: Task<Void, Never>?

    /// 409 の後に編集画面で示すサーバーの今の値と、次の保存の版。409 が遅れて届き、その間に名簿・取得・保存で
    /// より新しい版を知っていたら、その値と版にする（409 の古い値を示したり、古い版で保存し直して 409 を繰り返したりしない）。
    func newestOwnProfile(after conflict: OwnProfile) -> OwnProfile {
        guard let shown = ownStatus.shown, let rev = ownStatus.rev, rev > (conflict.rev ?? .min) else { return conflict }
        var profile = conflict
        profile.status = UserStatus(emoji: shown.emoji, text: shown.text, expiresAt: shown.expiresAt.flatMap(UserStatus.parseExpiry))
        profile.rev = rev
        return profile
    }

    /// 本人のステータスの編集を、`current`（表示中の本人の値）と分かっている最新の版で開く。値が分かるまでは開かない。
    func openStatusEditor(current: UserStatus?) {
        guard ownStatusLoad == .known else { return }
        presentedSheet = .userStatus(current: current, baseRev: ownStatusRev)
    }

    /// 保存の応答を、名簿の次の同期を待たずに本人の行へ反映する。応答の版以上の行が名簿に届くまで、保存した値を表示する。
    func applyOwnStatus(_ profile: OwnProfile) {
        guard active else { return }
        ownStatus.saved(profile)
        ownStatusConfirmed = true
        showOwnStatus()
        peopleChanged()
        // 応答は保存後の本人のプロフィール全体なので、在席・通知の一時停止の表示と、その版もそろえる。
        presence.adopt(profile)
        timeZone.receiveOtherSave(profile)
    }

    /// 在席・通知の一時停止の保存の応答（保存後の本人のプロフィール全体）。受け入れた本人の行より版が新しいときだけ、
    /// ステータスもその値にそろえる（同じ版なら名簿の行を優先し、まだ名簿に届いていない、より新しい保存は表示を保つ）。
    /// 版を返さない旧 API（#1295 より前の契約）の応答では、ステータスを変えない。
    func receiveOwnProfileAnswer(_ profile: OwnProfile) {
        guard active else { return }
        timeZone.receiveOtherSave(profile)
        guard ownStatus.receiveProfile(UserStatusRow(profile)) else { return }
        ownStatusConfirmed = true
        showOwnStatus()
        peopleChanged()
    }

    /// タイムゾーンの保存の応答（保存後の本人のプロフィール全体）。タイムゾーンは `TimeZoneStore` が受け取る。ほかの端末が
    /// その間に保存した手動の設定・通知の一時停止・ステータスを含むことがあるので、版を比べて在席とステータスにも使う。
    func receiveTimeZoneSaveAnswer(_ profile: OwnProfile) {
        guard active else { return }
        presence.adoptZoneSave(profile)
        guard ownStatus.receiveProfile(UserStatusRow(profile)) else { return }
        ownStatusConfirmed = true
        showOwnStatus()
        peopleChanged()
    }

    /// 保存が 409（`profile_conflict`）で拒否されたとき、応答にあるサーバーの今の本人のプロフィールを使う。
    func adoptOwnProfile(_ profile: OwnProfile) {
        guard active else { return }
        ownStatus.receiveProfile(UserStatusRow(profile))
        ownStatusConfirmed = true
        showOwnStatus()
        peopleChanged()
        presence.adopt(profile)
        timeZone.receiveOtherSave(profile)
    }

    /// 取得で届いた本人の行を受け取り、名簿に置く本人の行を返す。`fresh` はサーバーから届いた行か
    /// （保持中の名簿から引き継いだ行は、表示のために重ねた値を含むので、値が分かった後は受け取らない。
    /// 保存済みの名簿の行は、値が分かる前の表示にだけ使い、編集を開く条件にしない）。
    /// 版の古い行は使わず、受け入れた最新の値か、まだ名簿に届いていない保存した値に置き換える。
    private func receiveOwnRow(_ person: Person, fresh: Bool) -> Person {
        if fresh || !ownStatus.known { ownStatus.receive(UserStatusRow(person)) }
        if fresh {
            ownStatusConfirmed = true
            // 名簿には手動の離席と通知の一時停止がないので、表示している設定より新しい版が届いたら本人のプロフィールを読む。
            if let rev = person.profile_rev { ownProfileChanged(rev) }
        }
        return ownStatus.shown.map(person.applying) ?? person
    }

    /// 表示する本人の値を、共有ユーザーと全件名簿の本人の行に置く。
    private func showOwnStatus() {
        guard let shown = ownStatus.shown else { return }
        people[user.id] = (people[user.id] ?? user).applying(shown)
        if let own = directory?[user.id] { directory?[user.id] = own.applying(shown) }
    }

    /// 保存済みの名簿を復元した後に呼ぶ。本人の行を記録する。
    private func restoreOwnStatus() {
        if let own = people[user.id] { people[user.id] = receiveOwnRow(own, fresh: false) }
    }

    /// 共有ユーザーの取得に成功し、本人の行がなかったとき（所属 0 件・ゲストなど）だけ、`GET /api/users/me/profile` を読み、
    /// 読み終わるまで待つ。プロフィール画面と再試行が呼ぶ。読めたらセッションで読み直さず、進行中の取得は共有する（失敗したら次に呼んだときにやり直す）。
    func loadOwnStatusIfMissing() async {
        guard ownRowMissing else { return }
        await loadOwnProfile()
    }

    /// 本人のプロフィール（`GET /api/users/me/profile`）を読み、在席・手動の離席・通知の一時停止を在席の共有処理へ、
    /// ステータスを本人の行へ渡す。セッションの開始時に 1 回だけ送り、進行中の取得は共有する。失敗したら、次に呼んだとき
    /// （本人メニューやプロフィールを開いたとき）にやり直す。15 秒（`ownProfileTimeout`）で応答がなければ失敗にする。
    func loadOwnProfile() async {
        guard active else { return }
        if ownStatusTask == nil { startOwnStatus() }
        await ownStatusTask?.value
    }

    /// 本人メニューを開いたとき。設定がまだ分からないか、最後の取得に失敗したか、名簿に本人の行がない
    /// （名簿の版で別の端末の変更を知れない）ときに読み直す。読んでいる間は、その取得を待つ。
    func reloadOwnProfileIfStale() async {
        guard active else { return }
        // 読んでいる間なら、その取得を待つ。読んでいる間は失敗の印を消しているので、取得の後にまだ読み直すべき
        // （失敗した・名簿に本人の行がない）かを判定し、そうならもう 1 回だけ読む（ほかの端末の変更による読み直しを含む）。
        if ownProfileReading {
            ownProfileRecheck = true
            await ownStatusTask?.value
            return
        }
        guard ownProfileStale else { return }
        startOwnStatus()
        await ownStatusTask?.value
    }

    /// 本人の設定を読み直すべきか（本人メニューを開いたとき・回線が戻ったとき）。
    private var ownProfileStale: Bool { !presence.own.profileKnown || ownProfileFailed || ownRowMissing }

    /// 読み終えた。読んでいる間に読み直しを求められていたら、もう 1 回だけ読む。
    private func finishOwnProfileRead(_ token: UUID) {
        guard sessionToken == token else { return }
        ownProfileReading = false
        let forced = ownProfileForcedAgain
        let recheck = ownProfileRecheck
        ownProfileRecheck = false
        guard active else { return }
        // 読んでいる間に回線が戻った・本人メニューを開いた後も、まだ読み直すべき（失敗した・名簿に本人の行がない）なら、もう 1 回だけ読む。
        if recheck, lastOnline, ownProfileStale {
            ownProfileReadAgain = false
            ownProfileForcedAgain = false
            startOwnStatus()
            return
        }
        guard ownProfileReadAgain || forced else { return }
        ownProfileReadAgain = false
        ownProfileForcedAgain = false
        // 読んだ設定の版が、読んでいる間に名簿で知った版に追いついていれば、読み直さない（版の分からない読み直しは除く）。
        if !forced, let requested = ownProfileRequestedRev, let known = presence.settingsRev, known >= requested { return }
        startOwnStatus()
    }

    /// 設定の「アカウントとプロフィール」を開いたとき。タイムゾーンだけの変更は版を進めず、名簿の版では分からないので、本人の
    /// プロフィールを 1 回読む。読んでいる間（本人メニューを開いたときの `reloadOwnProfileIfStale` を含む）なら、その取得を共有する。
    func reloadOwnProfileForSettings() {
        guard active, !ownProfileReading else { return }
        startOwnStatus()
    }

    /// 本人のプロフィールをもう 1 回読む。タイムゾーンの保存の応答を使わなかったときに呼ぶ。読んでいる間なら、その取得は
    /// 保存の応答より前に読み始めたかもしれないので、その後に 1 回読む。
    func rereadOwnProfile() {
        guard active else { return }
        if ownProfileReading {
            ownProfileForcedAgain = true
            return
        }
        startOwnStatus()
    }

    /// 本人のプロフィールの最後の取得に失敗し、まだ読み直していないか（在席・通知の一時停止の再読み込みに使う）。
    private(set) var ownProfileFailed = false

    /// 本人の値を読めなかったときの再試行。共有ユーザーに本人がいなければ本人のプロフィールを、そうでなければ共有ユーザーを読み直す。
    func retryOwnStatus() async {
        guard active else { return }
        if ownRowMissing {
            ownStatusFailed = false
            await loadOwnStatusIfMissing()
        } else { await retryPeopleSync() }
    }

    /// 名簿の再読み込み。更新中なら `refresh()` は何もせずに戻るので、その更新が終わった後に 1 回だけ更新し直す。
    /// 失敗の表示は、名簿の取得を実際に始めたときに消す（`refresh`）。
    private func retryPeopleSync() async {
        guard active else { return }
        if loading { peopleRetryPending = true } else { await refresh() }
    }

    /// 名簿の本人の行の版。表示している在席・通知の設定の版より新しければ、本人のプロフィールを 1 回読む。
    /// 読んでいる間（セッションの最初の取得を含む）に届いた分は、読み終えた後に、読んだ版がそれより古いときだけ 1 回にまとめて読む。
    /// 同じ版では読み直さない。
    private func ownProfileChanged(_ rev: Int64) {
        guard active, rev > (ownProfileRequestedRev ?? .min) else { return }
        if ownProfileReading {
            ownProfileRequestedRev = rev
            ownProfileReadAgain = true
            return
        }
        // 表示している設定より新しい版か、最初の取得に失敗して設定がまだ分からないときに読む。
        if let known = presence.settingsRev {
            guard rev > known else { return }
        } else {
            guard ownProfileFailed, !presence.own.profileKnown else { return }
        }
        ownProfileRequestedRev = rev
        startOwnStatus()
    }

    /// 回線の有無が変わった。在席の共有処理へ渡し、回線が戻ったときに本人のプロフィールがまだ分からない（最初の取得の失敗を含む）か、
    /// 名簿に本人の行がない（切断の間の別の端末の変更を名簿の版で知れない）なら読み直す。
    func connectionChanged(online: Bool) {
        let wasOffline = !lastOnline
        lastOnline = online
        presence.connectionChanged(online: online)
        guard online, wasOffline, active else { return }
        // 読んでいる間なら、その取得が終わった後に、まだ読み直すべきなら 1 回だけ読む（失敗した取得を回線の復帰の後に試し直す）。
        // 読んでいる間は失敗の印を消しているので、読み直すべきかは読み終えた後に判定する（設定を読めた後の読み直しも含む）。
        if ownProfileReading {
            ownProfileRecheck = true
            return
        }
        guard ownProfileStale else { return }
        startOwnStatus()
    }

    @ObservationIgnored private var lastOnline = true

    /// 本人のプロフィールを読んでいるか。読んでいる間の読み直しの要求は `ownProfileReadAgain` にまとめる。
    @ObservationIgnored private var ownProfileReading = false
    @ObservationIgnored private var ownProfileReadAgain = false
    /// 版によらない読み直し（`rereadOwnProfile`）を、読んでいる間に求められたか。
    @ObservationIgnored private var ownProfileForcedAgain = false
    /// 読んでいる間に回線が戻った、または本人メニューを開いた。読み終えた後に、まだ読み直すべきなら 1 回だけ読む。
    @ObservationIgnored private var ownProfileRecheck = false
    /// 名簿の版で読み直しを求めた最後の版。
    @ObservationIgnored private var ownProfileRequestedRev: Int64?
    /// 本人のプロフィールの取得の期限（認証の待ちから応答の受信まで）。過ぎたら失敗とし、待っている読み直しがあれば進む
    /// （遅い応答で、読んでいる間に届いた新しい版の読み直しを止めない）。テストは短くする。
    @ObservationIgnored var ownProfileTimeout: Duration = .seconds(15)

    private func startOwnStatus() {
        let token = sessionToken
        ownStatusFailed = false
        ownProfileFailed = false
        ownProfileReading = true
        let read = presence.beginProfileRead()
        let zoneRead = timeZone.beginRead()
        let client = self.client
        let timeout = ownProfileTimeout
        ownStatusTask = Task { [weak self] in
            guard let self else { return }
            defer { finishOwnProfileRead(token) }
            let profile: OwnProfile
            do { profile = try await RequestDeadline.run(timeout) { try await client.ownStatus() } }
            catch {
                guard active, sessionToken == token else { return }
                if case ZooError.expiredSession = error { report(error) }
                ownStatusTask = nil
                if !ownStatusConfirmed { ownStatusFailed = true }
                ownProfileFailed = true
                // 名簿の版による読み直しに失敗したら、同じ版でも次の名簿の行や本人メニューから読み直せるようにする。
                ownProfileRequestedRev = nil
                // タイムゾーンの読み直しを待っていたら、時間をおいて読み直す。
                timeZone.readFailed()
                return
            }
            guard active, sessionToken == token else { return }
            presence.receive(profile, from: read)
            timeZone.receiveRead(profile, from: zoneRead)
            // 版の分かる値は、名簿の同じ版の行より優先しない。版を返さない旧 API は、そのまま使う。
            if profile.rev == nil { ownStatus.receive(UserStatusRow(profile)) } else { ownStatus.receiveProfile(UserStatusRow(profile)) }
            ownStatusConfirmed = true
            showOwnStatus()
            peopleChanged()
        }
    }

    /// ステータスに使うカスタム・アカウントの絵文字の一覧。カスタムは期限つきで再利用し、アカウントは未取得のときだけ読む。
    /// どちらも取得中なら、その取得を待つ（画面ごとに要求を重ねない）。空の一覧も取得済みとして扱う。
    func loadStatusEmojis() async {
        async let emojis: Void = loadEmojis()
        if !emojiAccountsLoaded, emojiAccountError == nil { await loadEmojiAccounts() }
        await emojis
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
            let channel = try await client.directMessage(userIDs: [user.id])
            try Task.checkCancellation()
            guard active, unchanged() else { return }
            addAndOpen(channel, members: [user.id])
        } catch {
            if unchanged() { report(error) }
        }
    }

    func name(for channel: Channel) -> String {
        guard channel.is_dm else { return channel.channel_name }
        if channel.isSelfDM(userID: user.id) { return "\(selfPerson.name)（自分）" }
        if channel.isGroupDM {
            let names = (groupMembers[channel.id] ?? []).filter { $0 != user.id }.compactMap { people[$0]?.name }
                .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            guard !names.isEmpty else { return "グループDM" }
            let summary = names.prefix(3).joined(separator: "、")
            return names.count > 3 ? "\(summary) ほか\(names.count - 3)人" : summary
        }
        return directMessagePeer(for: channel)?.name ?? "ダイレクトメッセージ"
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
        guard channel.is_dm, !channel.isGroupDM else { return nil }
        // 自分自身との DM の「相手」は自分。
        if channel.isSelfDM(userID: user.id) { return selfPerson }
        let ids = channel.channel_name.split(separator: ":").dropFirst().map(String.init).filter { $0 != user.id }
        guard ids.count == 1 else { return nil }
        return people[ids[0]]
    }

    func refresh() async {
        guard active, !loading else { return }
        let epoch = channelGeneration
        loading = true
        var readRevision = readStateRevision
        defer {
            loading = false
            if refreshAfterLeavePending || peopleRetryPending {
                refreshAfterLeavePending = false
                peopleRetryPending = false
                Task { await refresh() }
            }
        }
        // 共有ユーザーの同期は一覧・未読の反映を待たせない。完了後に別の世代ガードで反映する。
        // 取得中の更新が重なっても 1 件にまとめ、遅れた応答が新しい結果を上書きしないようにする。
        let sharedPeople = peopleInFlight
        let peopleTask = sharedPeople ?? Task { try await client.peopleSnapshot() }
        if sharedPeople == nil {
            fetchClock += 1
            peopleInFlightStamp = fetchClock
            // 名簿の取得を実際に始めたときに、前の失敗の表示を消す（結果が出るまでは読み込み中）。
            peopleSyncFailed = false
            if !ownStatusConfirmed, !ownRowMissing { ownStatusFailed = false }
        }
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
            for id in removedIDs { channelRevocationGenerations[id] = UUID() }
            self.channels = channels.filter { $0.deleted_at == nil }.map { reconcileChannel($0, confirmsWrite: true) }.sorted {
                $0.channel_name.localizedStandardCompare($1.channel_name) == .orderedAscending
            }
            peopleHandedOff = true
            Task { await applyPeople(peopleTask, epoch: epoch, stamp: peopleStamp) }
            unread = Set(states.filter(\.has_unread).map(\.channel_id))
            readStateRevision = UUID()
            applyListedMemberships(states)
            #if DEBUG
            openCaptureScreen()
            #endif
            let visibleIDs = Set(self.channels.map(\.id))
            for id in visibleIDs { calls.authorizeChannel(id) }
            channelWrites = channelWrites.filter { visibleIDs.contains($0.key) }
            channelPath.removeAll { !visibleIDs.contains($0.channelID) }
            dmPath.removeAll { !visibleIDs.contains($0.channelID) }
            if let lastChannelID, !visibleIDs.contains(lastChannelID) { self.lastChannelID = nil }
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
        } catch {
            // 共有ユーザーの取得を引き渡す前に同期が失敗し、本人の値もまだ分からないときは、プロフィール画面で再試行できるようにする。
            if !peopleHandedOff, !(error is CancellationError) {
                if !ownStatusConfirmed { ownStatusFailed = true }
                if !peopleSynced { peopleSyncFailed = true }
            }
            report(error)
        }
    }

    /// 全員が必要な画面用。取得前は共有ユーザーだけを返す。
    var directoryPeople: [Person] { Array((directory ?? people).values) }

    /// 全員が必要な画面を開くたびに呼ぶ。同時に開いた画面は進行中の取得を共有し、再訪時は shape の差分で最新にする。
    func loadDirectory() async {
        guard active else { return }
        if let directoryTask { await directoryTask.value; return }
        // チャンネルの増減では破棄せず、サインアウト・アカウント切替（sessionToken の更新）でだけ破棄する。
        let token = sessionToken
        fetchClock += 1
        let stamp = fetchClock
        peopleDirectoryLoading = true
        directoryLastFresh = false
        let task = Task { [weak self] in
            guard let self else { return }
            defer { if sessionToken == token { peopleDirectoryLoading = false } }
            let all: [Person], fresh: Bool
            do { (all, fresh) = try await client.directorySnapshot() }
            catch {
                guard active, sessionToken == token else { return }
                if case ZooError.expiredSession = error { report(error) }
                directoryFailed = true
                directoryLastFresh = false
                return
            }
            guard active, sessionToken == token else { return }
            // 取り直した全件名簿にいる相手は、閲覧できると確かめられたので、共有名簿から外れた後も全件名簿の行を使う。
            if fresh {
                let listed = Set(all.map(\.id))
                let confirmed = memberLeftRoster.intersection(listed)
                if !confirmed.isEmpty { memberLeftRoster.subtract(confirmed) }
            }
            // 保存済みの名簿を復元しただけのときは、古い一覧の案内と再読み込みを出す。
            directoryFailed = !fresh
            var next = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
            directoryLastFresh = fresh
            // 全件名簿の本人の行は、共有ユーザーの行を重ねる前に版で受け取る（後から始めた共有ユーザーの取得が
            // 古い版を先に返していても、全件名簿の新しい版を失わない）。
            let previousPeople = people
            if fresh, let own = next[user.id] { _ = receiveOwnRow(own, fresh: true) }
            if !fresh {
                // オフラインで保存済みの名簿を復元したときは、保持中の名簿を維持する（共有ユーザーの更新は applyPeople が重ねている）。
                // 名簿がまだないときだけ、このセッションで受け取った共有ユーザーの行を重ねる。
                if let directory { next = directory }
                else { for person in lastSharedPeople { next[person.id] = person } }
            } else if peopleAppliedStamp > stamp {
                // この取得より後に始めた共有ユーザーの結果が先に届いていたときは、その応答の行だけを保つ。
                for person in lastSharedPeople { next[person.id] = person }
            }
            if fresh { directoryStamp = stamp }
            // 重ねた後の本人の行も版で受け取り、古い行なら受け入れた値か、まだ届いていない保存した値に置き換える。
            if let own = next[user.id] { next[user.id] = receiveOwnRow(own, fresh: fresh) }
            showOwnStatus()
            guard next != directory || people != previousPeople else { return }
            directory = next
            peopleChanged()
        }
        directoryTask = task
        await task.value
        if directoryTask == task { directoryTask = nil }
    }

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
        var people: [Person], fresh: Bool
        switch result {
        case .success(let value): (people, fresh) = (value.people, value.fresh)
        case .failure(let error):
            // 認証切れは、従来どおり refresh の失敗と同じ経路で伝える。
            if case ZooError.expiredSession = error { report(error) }
            if !ownStatusConfirmed { ownStatusFailed = true }
            if !peopleSynced { peopleSyncFailed = true }
            return
        }
        let previousPeople = self.people
        let previousDirectory = directory
        // 全件名簿へ後から重ねる行は、サーバーから届いたままの値にする（本人の行を受け取り直しても、版で判定できる）。
        let received = people
        // 本人の行は版で受け取り、古い行なら受け入れた値か、まだ届いていない保存した値に置き換える。
        let ownIndex = people.firstIndex { $0.id == user.id }
        if let ownIndex { people[ownIndex] = receiveOwnRow(people[ownIndex], fresh: fresh) }
        self.people = Dictionary(people.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        sharedPeopleIDs = Set(people.map(\.id))
        self.people.merge(resolvedAuthors) { current, _ in current }
        if fresh, ownRowMissing != (ownIndex == nil) { ownRowMissing = ownIndex == nil }
        if fresh { peopleSynced = true; peopleSyncFailed = false }
        else if !peopleSynced { peopleSyncFailed = true }
        // サーバーから本人の値を受け取れず、保存済みの名簿しか読めなかったときは、プロフィール画面で再試行できるようにする。
        if !fresh, !ownStatusConfirmed { ownStatusFailed = true }
        // 全件名簿は、取得できた時点の内容を優先し、その後に届いた共有ユーザーの更新だけを重ねる。
        // 全件名簿より後に始めた取得の結果だけを重ねる（先に始めた古い応答で、新しい名簿を戻さない）。
        // オフラインで復元した保存済みの共有ユーザーは、サーバーで確認していないため全件名簿へ重ねない。
        if fresh, stamp >= peopleAppliedStamp { lastSharedPeople = received }
        if fresh { peopleAppliedStamp = max(peopleAppliedStamp, stamp) }
        if fresh, directory != nil, stamp > directoryStamp { for person in people { directory?[person.id] = person } }
        // 共有ユーザーに本人がいない（所属 0 件など）ときも、受け取った本人の値（本人のプロフィールを含む）と保存した値を使う。
        showOwnStatus()
        // 全件名簿だけが変わった場合（無効化・再有効化など）も、Siri の候補の再登録のために通知する。
        if self.people != previousPeople || directory != previousDirectory { peopleChanged() }
    }

    func run() async {
        if !hasLoaded {
            // 一覧全体の控えを読めたときは、テーマトピックの控えも読み済み（同じキーを読み直さない）。
            var restoredWorkspace = false
            do {
                let epoch = channelGeneration
                if let cached = try await client.cachedWorkspace(), active, !hasLoaded, !Task.isCancelled,
                   channelGeneration == epoch {
                    if let pins = cached.pins { applyPins(pins) }
                    if let topics = cached.themeTopics, !hasFetchedThemeTopics { themeTopics = topics.validTopics }
                    channels = cached.channels.filter { $0.deleted_at == nil }.map { applyingDowngradeCheck($0) }.sorted { $0.channel_name.localizedStandardCompare($1.channel_name) == .orderedAscending }
                    people = Dictionary(cached.people.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                    sharedPeopleIDs = Set(people.keys)
                    unread = Set(cached.readStates.filter(\.has_unread).map(\.channel_id))
                    readStateRevision = UUID()
                    applyListedMemberships(cached.readStates)
                    hasLoaded = true
                    restoredWorkspace = true
                    restoreOwnStatus()
                    peopleChanged()
                } else if let cachedPeople = try await client.cachedPeople(), active, !hasLoaded, !Task.isCancelled,
                          channelGeneration == epoch {
                    people = Dictionary(cachedPeople.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
                    sharedPeopleIDs = Set(people.keys)
                    restoreOwnStatus()
                    peopleChanged()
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
        let initialLoadDeadline = Task {
            guard active, !hasLoadedPins else { return }
            do { try await Task.sleep(for: initialLoadTimeout) } catch { return }
            guard active, !Task.isCancelled, !hasLoadedPins, pinsError == nil else { return }
            // 初回の同期が遅くても、取得済みの通常一覧を操作できるようにする。
            pinsError = "ピン留めの取得に時間がかかっています。"
        }
        defer { initialLoadDeadline.cancel() }
        var delay = 2
        while active, !Task.isCancelled {
            let changes = AsyncThrowingStream<Void, Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
            let subscription = Task {
                do {
                    try await client.observeChannelPinChanges { changes.continuation.yield(()) }
                    changes.continuation.finish(throwing: ZooError.invalidResponse)
                } catch { changes.continuation.finish(throwing: error) }
            }
            do {
                defer { subscription.cancel() }
                for try await _ in changes.stream {
                    try Task.checkCancellation()
                    guard active else { return }
                    try await fetchPins()
                    delay = 2
                }
                return
            } catch {
                guard active, !Task.isCancelled else { return }
                if case ZooError.expiredSession = error { report(error); return }
                // 接続できない間は保存済みの一覧を使い、購読の再接続時に版も確認する。
                await loadPins()
                guard active, !Task.isCancelled else { return }
                pinsError = "ピン留めの更新を取得できません。接続を確認して再試行しています。"
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    func markChannelRead(_ channel: Channel) async {
        guard active, !Task.isCancelled, !channel.is_dm,
              channel.deleted_at == nil, unread.contains(channel.id),
              markingReadChannelIDs.insert(channel.id).inserted else { return }
        readUpdateError = nil
        defer { markingReadChannelIDs.remove(channel.id) }
        do {
            var readRevision = (readListRevision, channelReadRevisions[channel.id])
            var state = try await client.markChannelRead(channelID: channel.id)
            try Task.checkCancellation()
            guard active else { return }
            // 待機中に一覧が新着を反映した可能性があるため、遅れた保存応答だけでは未読を消さない。
            while readRevision != (readListRevision, channelReadRevisions[channel.id]) {
                readRevision = (readListRevision, channelReadRevisions[channel.id])
                state = try await client.readState(channelID: channel.id, allowCached: false)
                try Task.checkCancellation()
                guard active else { return }
            }
            if state.has_unread { unread.insert(channel.id) }
            else { unread.remove(channel.id) }
            readStateRevision = UUID()
            channelReadRevisions[channel.id] = UUID()
        } catch {
            guard active, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            else { readUpdateError = "「\(name(for: channel))」を既読にできませんでした。もう一度お試しください。" }
        }
    }

    /// 保存済みのテーマトピックで、取得を待たずにフォルダへ分ける。
    /// 共有ユーザーなど他の控えがなく一覧を復元できなかったときも、テーマトピックだけは使う。
    /// 取得済みの結果は、古い控えで上書きしない。
    func restoreCachedThemeTopics() async {
        guard active, !hasFetchedThemeTopics, themeTopics.isEmpty, !Task.isCancelled else { return }
        let token = sessionToken
        guard let cached = try? await client.cachedThemeTopics(), active, sessionToken == token,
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
        let token = sessionToken
        let id = UUID()
        // 本体の終わりで自分の登録だけを外す。ループの条件から解除までに中断点が無いため、
        // 終了前に届いた要求は次の反復で、終了後に届いた要求は新しい取得で扱う。
        let task = Task { [weak self] in
            guard let self else { return }
            defer { if themeTopicsTask?.id == id { themeTopicsTask = nil } }
            repeat {
                themeTopicsReloadPending = false
                await fetchThemeTopics(token: token)
            } while themeTopicsReloadPending && active && sessionToken == token && !Task.isCancelled
        }
        themeTopicsTask = (id, task)
        await task.value
    }

    private func fetchThemeTopics(token: UUID) async {
        do {
            let registry = try await client.themeTopics()
            guard active, sessionToken == token, !Task.isCancelled else { return }
            themeTopics = registry.validTopics
            hasFetchedThemeTopics = true
        } catch {
            guard active, sessionToken == token, !Task.isCancelled else { return }
            // 取得の失敗で参加中のチャンネルやフォルダを隠さない。セッション切れだけは伝える。
            if case ZooError.expiredSession = error { report(error) }
        }
    }

    func loadPins() async {
        guard active else { return }
        let epoch = revocationGeneration
        do {
            try await fetchPins(allowOfflineFallback: true)
        } catch {
            guard active, revocationGeneration == epoch, !Task.isCancelled else { return }
            if case ZooError.expiredSession = error { report(error) }
            else { pinsError = "ピン留めを取得できませんでした。" }
        }
    }

    private func fetchPins(allowOfflineFallback: Bool = false) async throws {
        let epoch = revocationGeneration
        let result = try await client.channelPins(allowOfflineFallback: allowOfflineFallback)
        try Task.checkCancellation()
        guard active, revocationGeneration == epoch else { throw CancellationError() }
        applyPins(result)
    }

    private func applyPins(_ result: ChannelPins) {
        // 更新前に始まった一覧取得で、保存済みの状態を巻き戻さない。
        guard result.version >= (pinsVersion ?? 0) else { return }
        pinsVersion = result.version
        hasLoadedPins = true
        confirmedPinIDs = result.pins.sorted {
            $0.position == $1.position ? $0.channel_id < $1.channel_id : $0.position < $1.position
        }.map(\.channel_id)
        showPins()
        pinsError = nil
    }

    /// 確定した並びに応答待ちの操作を重ねて表示する。ピン留めはサーバーと同じく末尾に足し、解除はすぐ外す。
    private func showPins() {
        var ids = confirmedPinIDs
        if let pending = pendingPin {
            if !pending.pinned { ids.removeAll { $0 == pending.id } }
            else if !ids.contains(pending.id) { ids.append(pending.id) }
        }
        pinnedChannelIDs = ids
    }

    func setChannelPinned(_ channel: Channel, pinned: Bool) async {
        guard active, !updatingPin, channel.deleted_at == nil, !pinned || channel.archive_at == nil else { return }
        updatingPin = true
        pinUpdateError = nil
        let epoch = revocationGeneration
        // 応答を待たずに一覧へ反映する。失敗したら確定した並びに戻る。
        pendingPin = (channel.id, pinned)
        showPins()
        defer {
            updatingPin = false
            if pendingPin?.id == channel.id {
                pendingPin = nil
                showPins()
            }
        }
        do {
            if pinsVersion == nil {
                let latest = try await client.channelPins(allowOfflineFallback: false)
                try Task.checkCancellation()
                guard active, revocationGeneration == epoch else { return }
                applyPins(latest)
            }
            for attempt in 0..<2 {
                try Task.checkCancellation()
                guard active, revocationGeneration == epoch, let version = pinsVersion else { return }
                do {
                    let result = try await client.setChannelPinned(id: channel.id, pinned: pinned, expectedVersion: version)
                    try Task.checkCancellation()
                    guard active, revocationGeneration == epoch else { return }
                    applyPins(result)
                    return
                } catch ZooError.rejected(409, _) where attempt == 0 {
                    let latest = try await client.channelPins(allowOfflineFallback: false)
                    try Task.checkCancellation()
                    guard active, revocationGeneration == epoch else { return }
                    applyPins(latest)
                }
            }
        } catch {
            guard active, revocationGeneration == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
            switch error {
            case ZooError.expiredSession: report(error)
            case ZooError.rejected(409, _): pinUpdateError = "別の端末でピン留めが変更されました。もう一度お試しください。"
            case ZooError.rejected(404, _): pinUpdateError = "このチャンネルは表示できなくなりました。"
            case ZooError.rejected(400, _): pinUpdateError = "ピン留めできませんでした。上限は50件で、アーカイブ済みのチャンネルは追加できません。"
            default: pinUpdateError = "ピン留めを変更できませんでした。接続を確認して、もう一度お試しください。"
            }
        }
    }

    /// 暗号化チャンネルとして見たことがあるのに、サーバーが平文のチャンネルだと返したときは（格下げ）、暗号化チャンネルとして
    /// 扱い続け、送信を止めて警告する（docs/e2ee.md の「格下げの検出」）。
    private func reconcileChannel(_ incoming: Channel, confirmsWrite: Bool = false) -> Channel {
        applyingDowngradeCheck(reconcileChannelCore(incoming, confirmsWrite: confirmsWrite))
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
        channels = channels.map { applyingDowngradeCheck($0) }
        for conversation in conversations.values {
            conversation.update(applyingDowngradeCheck(conversation.channel))
        }
    }

    private func reconcileChannelCore(_ incoming: Channel, confirmsWrite: Bool = false) -> Channel {
        let current = channels.first(where: { $0.id == incoming.id })
        let incoming = incoming.retainingPostingPolicy(from: current)
        // 書き込みの同期確認後も、先に始まった単件取得で表示を巻き戻さない。
        if let current,
           let currentDate = current.updated_at.flatMap(ZooDate.parse),
           currentDate > (incoming.updated_at.flatMap(ZooDate.parse) ?? .distantPast) {
            var merged = incoming
            merged.channel_name = current.channel_name
            merged.description = current.description
            merged.archive_at = current.archive_at
            merged.posting_policy = current.posting_policy
            merged.updated_at = current.updated_at
            return merged
        }
        guard let written = channelWrites[incoming.id] else { return incoming }
        let caughtUp = incoming.updated_at.flatMap(ZooDate.parse).map { date in
            written.updated_at.flatMap(ZooDate.parse).map { date >= $0 } ?? false
        } ?? false
        if caughtUp || incoming == written {
            if confirmsWrite { channelWrites[incoming.id] = nil }
            return incoming
        }
        // 書き込み直後の古いshapeでは編集した項目だけを保持し、閲覧権限の属性は同期結果を使う。
        var merged = incoming
        merged.channel_name = written.channel_name
        merged.description = written.description
        merged.archive_at = written.archive_at
        return merged
    }

    func loadMembers(channelID: String) async {
        guard active, !Task.isCancelled else { return }
        if let existing = memberRequests[channelID] {
            await existing.value
            return
        }
        let task = Task {
            defer { memberRequests[channelID] = nil }
            await fetchMembers(channelID: channelID)
        }
        memberRequests[channelID] = task
        await task.value
    }

    private func applyListedMemberships(_ states: [ChannelReadState]) {
        readListRevision = UUID()
        // 既読一覧にはアーカイブ済みのチャンネルが含まれないため、その参加状態はメンバー一覧から引き継ぐ。
        archivedIDsAtLastReadList = Set(channels.lazy.filter { $0.archive_at != nil }.map(\.id))
        // 非公開チャンネルは、サーバーが本人の参加行を確認してから一覧に載せる。
        let visiblePrivateArchives = channels.lazy.filter { $0.is_private && $0.archive_at != nil }.map(\.id)
        joinedChannelIDs = joinedChannelIDs.intersection(archivedIDsAtLastReadList)
            .union(visiblePrivateArchives).union(states.map(\.channel_id))
    }

    private func fetchMembers(channelID: String) async {
        let accessVersion = channelRevocationGenerations[channelID]
        let revision = memberRevisions[channelID]
        let previouslyJoined = joinedChannelIDs.contains(channelID)
        let wasArchived = channels.first(where: { $0.id == channelID })?.archive_at != nil
        let listRevision = readListRevision
        do {
            let members = try await client.members(channelID: channelID)
            var resolved: [Person] = []
            for id in Set(members.map(\.user_id)).sorted() {
                if let person = people[id] { resolved.append(person) }
                else { resolved.append(try await client.person(id: id)) }
            }
            try Task.checkCancellation()
            guard active, channelRevocationGenerations[channelID] == accessVersion,
                  memberRevisions[channelID] == revision else { return }
            let isArchived = channels.first(where: { $0.id == channelID })?.archive_at != nil
            let membershipRefreshed = readListRevision != listRevision && !archivedIDsAtLastReadList.contains(channelID)
            if previouslyJoined == joinedChannelIDs.contains(channelID),
               isArchived || (wasArchived && !membershipRefreshed) {
                if members.contains(where: { $0.user_id == user.id }) { joinedChannelIDs.insert(channelID) }
                else { joinedChannelIDs.remove(channelID) }
            }
            if !previouslyJoined, joinedChannelIDs.contains(channelID), !resolved.contains(where: { $0.id == user.id }) {
                resolved.append(user)
            }
            channelMembers[channelID] = resolved.filter { !$0.is_deactivated }.sorted {
                $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
            memberErrors[channelID] = nil
        } catch {
            guard active, !Task.isCancelled, channelRevocationGenerations[channelID] == accessVersion,
                  memberRevisions[channelID] == revision else { return }
            if case ZooError.expiredSession = error { report(error) }
            else { memberErrors[channelID] = "メンバーを取得できませんでした。" }
        }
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

    private func releaseClosedConversations(_ previous: [ChatRoute]) {
        let openIDs = Set((channelPath + dmPath).map(\.channelID))
        for id in Set(previous.map(\.channelID)).subtracting(openIDs) {
            conversations[id]?.releaseHistory()
        }
    }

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
            self?.emojisByKey[value].map { ":\($0.name):" } ?? ReactionEmoji.key(value)
        }
        store.onExpiredSession = { [weak self] in self?.onExpiredSession?() }
        store.onAccessRevoked = { [weak self] in self?.videoPlayback.stop(in: channel.id) }
        store.onRead = { [weak self] in
            guard let self else { return }
            unread.remove(channel.id)
            readStateRevision = UUID()
            channelReadRevisions[channel.id] = UUID()
        }
        store.onReactionAdded = { [weak self] emoji in self?.recentEmojis.record(emoji) }
        conversations[channel.id] = store
        return store
    }

    /// カスタム絵文字はほぼ変わらないので、取得済みの一覧はこの間は再取得しない。端末にも保存し、
    /// 期限後・起動時は ETag で再検証する（304 なら一覧を保つ）。手動の再読み込みは `force` で期限を待たない。
    private static let emojiFreshness: TimeInterval = 24 * 60 * 60
    @ObservationIgnored private var emojisCheckedAt: Date?
    @ObservationIgnored private var emojiEtag: String?
    @ObservationIgnored private var emojiCatalogStore: EmojiCatalogStore?
    @ObservationIgnored private var emojisHydrated = false

    private func applyEmojis(_ catalog: [WorkspaceEmoji]) {
        var byKey: [String: WorkspaceEmoji] = [:]
        for emoji in catalog {
            for name in [emoji.name] + emoji.aliases {
                byKey[":\(name):"] = emoji
            }
        }
        emojisByKey = byKey
        emojis = catalog
    }

    /// ログアウトで、端末に保存した一覧を消す。
    func forgetEmojiCatalog() { emojiCatalogStore?.remove() }

    @ObservationIgnored private var emojiMisses: [String: String?] = [:]
    @ObservationIgnored private var emojiMissAt: Date?
    @ObservationIgnored private var emojiMissTask: Task<Void, Never>?

    /// 表示データにあるのに一覧にない名前は、追加された可能性があるので再検証する。一覧が未取得なら何もしない。
    /// 同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする。
    private func noteUnknownEmoji(_ name: String) {
        // 連合リアクション（`apub:`）はワークスペースの一覧にない。
        guard active, emojisCheckedAt != nil, emojiMissTask == nil, !name.hasPrefix("apub:"),
              emojisByKey[":\(name):"] == nil else { return }
        if let tried = emojiMisses[name], tried == emojiEtag { return }
        if let at = emojiMissAt, Date().timeIntervalSince(at) < 300 { return }
        emojiMissAt = Date()
        if emojiMisses.count > 512 { emojiMisses.removeAll() }
        let tried = emojiEtag
        emojiMisses[name] = tried
        emojiMissTask = Task { [weak self] in
            await self?.loadEmojis(force: true)
            // 失敗した再検証は確認済みにしない（5分後に同じ名前でやり直せる）。
            if self?.emojiError != nil, self?.emojiMisses[name] == tried { self?.emojiMisses[name] = nil }
            self?.emojiMissTask = nil
        }
    }

    /// 取得中の一覧があれば、強制でないかぎりその取得を待つ（画面ごとに要求を重ねない）。
    func loadEmojis(force: Bool = false) async {
        guard active else { return }
        if !emojisHydrated {
            emojisHydrated = true
            if emojisCheckedAt == nil, let saved = emojiCatalogStore?.load() {
                applyEmojis(saved.emojis)
                emojiEtag = saved.etag
                emojisCheckedAt = saved.checkedAt
            }
        }
        if !force, emojiError == nil, let checked = emojisCheckedAt,
           Date().timeIntervalSince(checked) < Self.emojiFreshness { return }
        if !force, let emojiTask { await emojiTask.value; return }
        let epoch = UUID()
        emojiGeneration = epoch
        let task = Task { [weak self] in
            guard let self else { return }
            await fetchEmojis(epoch: epoch)
        }
        emojiTask = task
        await task.value
        if emojiTask == task { emojiTask = nil }
    }

    private func fetchEmojis(epoch: UUID) async {
        do {
            let response = try await client.emojiCatalog(ifNoneMatch: emojiEtag)
            guard active, emojiGeneration == epoch else { return }
            if let response {
                applyEmojis(response.emojis)
                emojiEtag = response.etag
            }
            emojisCheckedAt = Date()
            emojiError = nil
            emojiCatalogStore?.save(EmojiCatalogSnapshot(emojis: emojis, etag: emojiEtag, checkedAt: emojisCheckedAt ?? Date()))
        } catch {
            guard active, emojiGeneration == epoch, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            else { emojiError = "ワークスペースのスタンプを読み込めませんでした。" }
        }
    }

    func emoji(for key: String) -> WorkspaceEmoji? { emojisByKey[key] }

    func loadKitchenEmojis(_ codes: Set<String>) async {
        for code in codes.sorted() {
            guard active, !Task.isCancelled else { return }
            guard kitchenImages[code] == nil, let reaction = ReactionEmoji.kitchenReaction(from: code),
                  let url = await ReactionEmoji.kitchenImageURL(reaction) else { continue }
            guard active, !Task.isCancelled else { return }
            kitchenImages[code] = url
        }
    }

    func emojiImageURL(for key: String, message: Message?) -> URL? {
        emojiPresentation(for: key, message: message)?.url
    }

    func emojiLabel(for key: String, message: Message?) -> String {
        emojiPresentation(for: key, message: message)?.label ?? key
    }

    func knownEmojiCodes(in message: Message) -> Set<String> {
        if Self.isHomeMessage(message) {
            return Set(MessageContent.emojiCandidates(in: message.content).filter { emojiImageURL(for: $0, message: message) != nil })
        }
        return Set(MessageContent.emojiCandidates(in: message.content).filter { code in
            guard ReactionEmoji.kitchenReaction(from: code) == nil else { return false }
            if emoji(for: code) != nil || emojiImageURL(for: code, message: message) != nil { return true }
            guard code.hasPrefix(":@"), code.hasSuffix(":") else { return false }
            return emojiAccount(named: String(code.dropFirst(2).dropLast())) != nil
        })
    }

    private func emojiPresentation(for key: String, message: Message?) -> (url: URL, label: String)? {
        guard key.hasPrefix(":"), key.hasSuffix(":"), key.count > 2 else { return nil }
        let name = String(key.dropFirst().dropLast())
        // ホームの投稿は Web の `ActivityPubContent` と同じく、投稿に付いた絵文字（`emojis`）だけを画像にする。
        // ワークスペースの絵文字・アカウントスタンプ・Emoji Kitchen へは置き換えない。
        if let message, Self.isHomeMessage(message) {
            guard let url = message.display_data?.emojis[name]?.imageURL(relativeTo: client.serverURL) else { return nil }
            return (url, key)
        }
        if name.hasPrefix("@") {
            guard let url = emojiAccount(named: String(name.dropFirst()))?.avatarURL else { return nil }
            return (url, key)
        }
        let custom = emoji(for: key)
        if custom == nil, message?.display_data?.emojis[name] != nil { noteUnknownEmoji(name) }
        let spellings = [name] + (custom.map { [$0.name] + $0.aliases } ?? [])
        for spelling in spellings {
            if let url = message?.display_data?.emojis[spelling]?.imageURL(relativeTo: client.serverURL) { return (url, key) }
        }
        if let url = custom?.imageURL { return (url, key) }
        guard let url = kitchenImages[key] else { return nil }
        return (url, MessageContent.emojiLabel(key))
    }

    /// `HomePost.message` が作るホームの投稿の本文。
    private static func isHomeMessage(_ message: Message) -> Bool { message.id.hasPrefix("home-") }

    func emojiAccount(named username: String) -> EmojiAccount? { accountsByName[username] }

    /// アカウントの絵文字の一覧を読み直す。取得中なら、その取得を待つ（画面ごとに要求を重ねない）。
    func loadEmojiAccounts() async {
        guard active else { return }
        if let emojiAccountsTask { await emojiAccountsTask.value; return }
        let epoch = UUID()
        accountGeneration = epoch
        let task = Task { [weak self] in
            guard let self else { return }
            await fetchEmojiAccounts(epoch: epoch)
        }
        emojiAccountsTask = task
        await task.value
        if emojiAccountsTask == task { emojiAccountsTask = nil }
    }

    private func fetchEmojiAccounts(epoch: UUID) async {
        do {
            let accounts = try await client.emojiAccounts()
            guard active, accountGeneration == epoch else { return }
            accountsByName = Dictionary(accounts.map { ($0.username, $0) }, uniquingKeysWith: { first, _ in first })
            emojiAccounts = accounts
            emojiAccountsLoaded = true
            emojiAccountError = nil
        } catch {
            guard active, accountGeneration == epoch, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { onExpiredSession?() }
            else { emojiAccountError = "アカウントのスタンプを読み込めませんでした。" }
        }
    }

    /// 画面遷移を行わずに、サーバーから受け取ったチャンネルの暗号化状態と既存 `ConversationStore` を即時反映する。
    /// ショートカットの送信・下書きが暗号化 DM を検知して早期終了する場合も、開いている平文会話からの送信を防ぐ。
    @discardableResult
    func syncObservedChannel(_ channel: Channel) -> Channel {
        let index = channels.firstIndex(where: { $0.id == channel.id })
        let checked = applyingDowngradeCheck(channel.retainingPostingPolicy(from: index.map { channels[$0] }))
        if let index {
            channels[index] = checked
        }
        conversations[checked.id]?.update(checked)
        return checked
    }

    func addAndOpen(_ channel: Channel, joined: Bool = true, members: [String]? = nil) {
        guard active else { return }
        destinationGeneration = UUID()
        channelGeneration = UUID()
        let index = channels.firstIndex(where: { $0.id == channel.id })
        var channel = applyingDowngradeCheck(channel.retainingPostingPolicy(from: index.map { channels[$0] }))
        // POST /api/dms は投稿ポリシーを返さない。DM では既定の members から変更できない。
        if joined, channel.is_dm, channel.posting_policy == nil { channel.posting_policy = "members" }
        if let index {
            channels[index] = channel
        } else {
            channels.append(channel)
        }
        conversations[channel.id]?.update(channel)
        if joined { joinedChannelIDs.insert(channel.id) }
        if let members { groupMembers[channel.id] = members }
        selectedTab = opensInDirectMessages(channel) ? .directMessages : .channels
        if opensInDirectMessages(channel) { dmPath = [.channel(channel.id)] }
        else { channelPath = [.channel(channel.id)] }
    }

    func updateChannel(_ channel: Channel, name: String, description: String) async throws {
        try await mutateChannel(channel) {
            try await client.updateChannel(id: channel.id, name: name == channel.channel_name ? nil : name, description: description)
        }
    }

    func joinChannel(_ channel: Channel) async throws {
        guard active, let current = channels.first(where: { $0.id == channel.id }),
              !current.is_private, !current.is_dm, current.archive_at == nil, current.deleted_at == nil,
              !user.is_deactivated, conversations[channel.id]?.blocked != true else {
            throw ZooError.rejected(403, "このチャンネルには参加できません。")
        }
        guard !joinedChannelIDs.contains(channel.id) else { return }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        let accessVersion = channelRevocationGenerations[channel.id]
        try await client.joinChannel(id: channel.id)
        guard active, channelRevocationGenerations[channel.id] == accessVersion else { throw CancellationError() }
        recordChannelJoined(channel.id)
        if var members = channelMembers[channel.id], !members.contains(where: { $0.id == user.id }) {
            members.append(user)
            channelMembers[channel.id] = members.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        }
    }

    private func recordChannelJoined(_ id: String) {
        // 参加前に取得を始めた既読一覧で、参加済みの状態を巻き戻さない。
        readStateRevision = UUID()
        joinedChannelIDs.insert(id)
    }

    func archiveChannel(_ channel: Channel) async throws {
        try await mutateChannel(channel) { try await client.archiveChannel(id: channel.id) }
    }

    func unarchiveChannel(_ channel: Channel) async throws {
        try await mutateChannel(channel, allowingArchived: true) { try await client.unarchiveChannel(id: channel.id) }
    }

    func leaveChannel(_ channel: Channel) async throws {
        guard active, let current = channels.first(where: { $0.id == channel.id }),
              current.canLeave(by: user, joined: joinedChannelIDs.contains(channel.id)) else {
            throw ZooError.rejected(403, "この会話から退出できません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        channelGeneration = UUID()
        try await client.leaveChannel(id: channel.id)
        guard active else { throw CancellationError() }
        if channels.contains(where: { $0.id == channel.id }) { revokeChannel(channel.id) }
        guard !current.is_private, !current.is_dm else { return }
        // 退出で詳細画面が閉じても、共有の一覧から閲覧可能な公開チャンネルを復元する。
        if loading { refreshAfterLeavePending = true }
        else { await Task { await refresh() }.value }
    }

    func changeChannelMember(_ channel: Channel, person: Person, adding: Bool) async throws {
        guard active, let current = channels.first(where: { $0.id == channel.id }),
              conversations[channel.id]?.blocked != true,
              adding ? current.canAddMembers(by: user, joined: joinedChannelIDs.contains(channel.id))
                  && !person.is_bot && !person.is_deactivated : current.canRemoveMember(person, by: user) else {
            throw ZooError.rejected(403, "このメンバーを変更する権限がありません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        let accessVersion = channelRevocationGenerations[channel.id]
        if adding { try await client.addChannelMember(id: channel.id, userID: person.id) }
        else { try await client.removeChannelMember(id: channel.id, userID: person.id) }
        try Task.checkCancellation()
        guard active, channelRevocationGenerations[channel.id] == accessVersion else { throw CancellationError() }
        var members = channelMembers[channel.id] ?? []
        members.removeAll { $0.id == person.id }
        if adding {
            members.append(person)
            if person.id == user.id { recordChannelJoined(channel.id) }
        }
        channelMembers[channel.id] = members.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        memberErrors[channel.id] = nil
        // 書き込み前に始まった一覧だけを捨て、次回の共有取得では別端末の変更も受け入れる。
        memberRevisions[channel.id] = UUID()
    }

    private func mutateChannel(_ channel: Channel, allowingArchived: Bool = false, write: () async throws -> Channel) async throws {
        guard active, let current = channels.first(where: { $0.id == channel.id }),
              allowingArchived ? current.canAdminister(by: user) : current.canManage(by: user),
              conversations[channel.id]?.blocked != true else {
            throw ZooError.rejected(403, "このチャンネルを変更する権限がありません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        channelGeneration = UUID()
        let accessVersion = channelRevocationGenerations[channel.id]
        let written = try await write()
        try Task.checkCancellation()
        guard active, channelRevocationGenerations[channel.id] == accessVersion,
              written.id == channel.id, let index = channels.firstIndex(where: { $0.id == channel.id }),
              conversations[channel.id]?.blocked != true else { throw CancellationError() }
        if let currentDate = channels[index].updated_at.flatMap(ZooDate.parse),
           let responseDate = written.updated_at.flatMap(ZooDate.parse), currentDate > responseDate { return }
        channelGeneration = UUID()
        // 更新の応答も、一覧と同じく格下げの判定を通す（暗号化チャンネルを平文として返しても、暗号化の状態を保つ）。
        let updated = applyingDowngradeCheck(written.retainingPostingPolicy(from: channels[index]))
        channelWrites[channel.id] = updated
        channels[index] = updated
        conversations[channel.id]?.update(updated)
        if updated.archive_at != nil, calls.channel?.id == channel.id { calls.finish() }
    }

    func openThread(_ parentID: String, in store: ConversationStore, focusComposer: Bool) {
        guard active, path.last == .channel(store.channel.id), !store.blocked,
              store.message(id: parentID) != nil else { return }
        destinationGeneration = UUID()
        let route = ChatRoute.thread(channelID: store.channel.id, parentID: parentID, focusComposer: focusComposer)
        if opensInDirectMessages(store.channel) { dmPath.append(route) }
        else { channelPath.append(route) }
    }

    func closeThread(_ route: ChatRoute) {
        guard case .thread = route, path.last == route else { return }
        if selectedTab == .directMessages { dmPath.removeLast() }
        else { channelPath.removeLast() }
    }

    func openListedThread(_ parentID: String, in channel: Channel) {
        guard active, selectedTab == .channels, joinedChannelIDs.contains(channel.id),
              !channel.is_dm else { return }
        let store = conversation(for: channel)
        guard !store.blocked else { report(ZooError.rejected(403, "この会話を閲覧できません。")); return }
        destinationGeneration = UUID()
        store.prepareForThread(parentID)
        channelPath = [.channel(channel.id), .thread(channelID: channel.id, parentID: parentID, focusComposer: false)]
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
                    scheduleStatusClock()
                }
            } catch {
                if case ZooError.expiredSession = error { report(error); return }
            }
        }
    }

    /// 本人が通知を押した。ロックを解いた直後に前面へ来た場合も、開いた操作に数える。押したときに 1 回だけ呼ぶ
    /// （行き先を開くまでの再試行（`open`）は操作に数えない）。
    func notificationTapped(_ target: PushDestination) {
        guard active, target.userID.lowercased() == user.id.lowercased() else { return }
        presence.explicitlyOpened()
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
        guard active else { return false }
        let epoch = UUID()
        destinationGeneration = epoch
        do {
            let incoming = try await client.channel(id: channelID)
            try Task.checkCancellation()
            let channel = reconcileChannel(incoming)
            guard active, destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit,
                  channel.deleted_at == nil else { return false }
            let store = conversation(for: channel)
            store.update(channel)
            store.focusedMessageID = messageID
            addAndOpen(channel, joined: false)
            if let threadID {
                openThreadDestination(threadID, in: store, messageID: messageID)
            } else if let parentID = store.focusedThreadID { openThread(parentID, in: store, focusComposer: false) }
            return true
        } catch {
            if destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit { report(error) }
            return false
        }
    }

    /// 検索結果を開く。返信は親が未取得でも、親のスレッドを開いてその返信へ移動する。
    func openSearchResultInTab(_ destination: SearchDestination) async -> Bool {
        guard selectedTab == .search else { return false }
        // 取得中に別のタブへ移ったら、遅れて届いた応答でタブを奪わない。
        return await openSearchResult(destination, requiredVisit: tabVisit)
    }

    func openSearchResult(_ destination: SearchDestination, requiredVisit: UUID? = nil) async -> Bool {
        guard let parentID = destination.parentID else {
            return await openMessage(channelID: destination.channelID, messageID: destination.messageID, requiredVisit: requiredVisit)
        }
        guard active else { return false }
        let epoch = UUID()
        destinationGeneration = epoch
        do {
            let incoming = try await client.channel(id: destination.channelID)
            try Task.checkCancellation()
            let channel = reconcileChannel(incoming)
            guard active, destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit,
                  channel.deleted_at == nil, channel.encrypted != true else { return false }
            let store = conversation(for: channel)
            store.update(channel)
            guard !store.blocked else { throw ZooError.rejected(403, "この会話を閲覧できません。") }
            addAndOpen(channel, joined: false)
            openThreadDestination(parentID, in: store, messageID: destination.messageID)
            return true
        } catch {
            if destinationGeneration == epoch, requiredVisit == nil || requiredVisit == tabVisit { report(error) }
            return false
        }
    }

    private func openThreadDestination(_ parentID: String, in store: ConversationStore, messageID: String?) {
        // スレッドの準備が移動先を消すため、返信へのフォーカスは準備後に設定する。
        store.prepareForThread(parentID)
        store.focusedMessageID = messageID
        let route = ChatRoute.thread(channelID: store.channel.id, parentID: parentID, focusComposer: false)
        if opensInDirectMessages(store.channel) { dmPath = [.channel(store.channel.id), route] }
        else { channelPath = [.channel(store.channel.id), route] }
    }

    func isChannelAccessCurrent(_ id: String?, since generations: [String: UUID]) -> Bool {
        guard active else { return false }
        guard let id else { return channelRevocationGenerations == generations }
        return channelRevocationGenerations[id] == generations[id]
    }

    func revokeChannel(_ id: String, retaining channel: Channel? = nil) {
        guard active else { return }
        if #available(iOS 27.0, *) { ZooSentMessageStore.shared.revokeChannel(id, in: self) }
        channelGeneration = UUID()
        revocationGeneration = UUID()
        channelRevocationGenerations[id] = UUID()
        forwardedMessages.invalidate()
        destinationGeneration = UUID()
        readStateRevision = UUID()
        channelReadRevisions[id] = UUID()
        channels.removeAll { $0.id == id }
        if let channel {
            channels.append(channel)
            channels.sort { $0.channel_name.localizedStandardCompare($1.channel_name) == .orderedAscending }
        }
        channelWrites[id] = nil
        conversations.removeValue(forKey: id)?.shutdown()
        channelPath.removeAll { $0.channelID == id }
        dmPath.removeAll { $0.channelID == id }
        if lastChannelID == id { lastChannelID = nil }
        unread.remove(id)
        readUpdateError = nil
        joinedChannelIDs.remove(id)
        pinnedChannelIDs.removeAll { $0 == id }
        confirmedPinIDs.removeAll { $0 == id }
        if pendingPin?.id == id { pendingPin = nil }
        pinsVersion = nil
        memberRequests[id]?.cancel()
        channelMembers[id] = nil
        memberRevisions[id] = UUID()
        memberErrors[id] = nil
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
        channelGeneration = UUID()
        memberRequests.values.forEach { $0.cancel() }
        memberRequests = [:]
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
        channelNotifications.shutdown()
        notificationKeywords.shutdown()
        threads.shutdown()
        search.shutdown()
        pinnedChannelIDs = []; pinsError = nil; channelMembers = [:]; memberErrors = [:]
        pinsVersion = nil; pinUpdateError = nil; confirmedPinIDs = []; pendingPin = nil
        themeTopics = []; hasFetchedThemeTopics = false
        themeTopicsTask?.task.cancel(); themeTopicsTask = nil; themeTopicsReloadPending = false
        memberRevisions = [:]
        channels = []
        channelWrites = [:]
        people = [:]
        directory = nil
        statusClockTask?.cancel(); statusClockTask = nil; statusClockTarget = nil; shownStatusRows = [:]; shownStatusDeadlines = [:]
        ownStatus = OwnStatusTracker()
        ownStatusTask?.cancel(); ownStatusTask = nil; ownRowMissing = false; ownStatusFailed = false; ownStatusConfirmed = false; ownProfileFailed = false
        ownProfileReading = false; ownProfileReadAgain = false; ownProfileForcedAgain = false; ownProfileRecheck = false; ownProfileRequestedRev = nil
        presence.shutdown()
        timeZone.shutdown()
        directoryFailed = false
        peopleDirectoryLoading = false
        directoryStamp = 0; peopleAppliedStamp = 0
        directoryLastFresh = false; lastSharedPeople = []
        peopleRetryPending = false
        peopleSynced = false; peopleSyncFailed = false; sharedPeopleIDs = []; memberProfiles = [:]; memberProfileFailed = []; memberProfileInRoster = []; memberLeftRoster = []; lastSharedPeopleIDs = []; memberProfileOpen = []
        for task in memberProfileTasks.values { task.cancel() }
        memberProfileTasks = [:]
        sessionToken = UUID()
        directoryTask?.cancel(); directoryTask = nil
        peopleInFlight?.cancel(); peopleInFlight = nil
        prefetchTasks.values.forEach { $0.cancel() }; prefetchTasks = [:]; prefetchedChannelIDs = []
        resolvedAuthors = [:]
        unread = []
        markingReadChannelIDs = []
        readUpdateError = nil
        emojis = []; emojisCheckedAt = nil; emojiEtag = nil
        emojiTask?.cancel(); emojiTask = nil; emojiGeneration = UUID()
        emojiAccountsTask?.cancel(); emojiAccountsTask = nil; emojiAccountsLoaded = false; accountGeneration = UUID()
        emojisByKey = [:]
        emojiError = nil
        emojiAccounts = []
        accountsByName = [:]
        emojiAccountError = nil
        groupMembers = [:]
        joinedChannelIDs = []
        channelPath = []
        dmPath = []
        profileTab = nil
        profileSettingsShown = false
        publicProfile = nil
        profileLoadRequest = nil
        profileLoadError = nil
        presentedSheet = nil
        attachmentPickerTarget = nil
        showingPhotos = false
        showingFiles = false
        composerFocusRequest = nil
        lastChannelID = nil
        selectedTab = .channels
    }
}
