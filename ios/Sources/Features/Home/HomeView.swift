import SwiftUI

/// iOS の「ホームを表示」の設定（端末ごと、既定はオン）。オフにするとホームと ActivityPub の表示を隠す。
enum HomeVisibilityPreference {
    static let key = "zoo.home.visible"

    /// 保存した値。未設定ならオン。起動引数（`-zoo.home.visible NO`）の文字列も `bool(forKey:)` で読む。
    static func isVisible(in defaults: UserDefaults?) -> Bool {
        guard let defaults, defaults.object(forKey: key) != nil else { return true }
        return defaults.bool(forKey: key)
    }
}

/// ホーム（ActivityPub）のタイムライン。Web・Android のホームと同じ 3 つのタイムラインを切り替えて読む。
struct HomeView: View {
    let store: HomeStore
    let workspace: WorkspaceStore
    let isActive: Bool
    /// 投稿を書くシートなどの、ホームの外の画面が上に重なっているか。重なっている間は通知を既読にしない。
    var noticesCovered = false
    @State private var searching = false

    var body: some View {
        // スレッドや投稿者のページを重ねている間は、下のタイムラインの購読と取得を止める。
        // ユーザー検索のシートが重なっている間も、背後の投稿の通知を既読にしない。
        HomeFeedList(store: store, workspace: workspace, isActive: isActive && workspace.homePath.isEmpty,
                     noticesCovered: noticesCovered || searching) {
            Picker("タイムライン", selection: Binding(get: { store.timeline }, set: { value in
                Task { await store.select(value) }
            })) {
                ForEach(HomeTimelineKind.allCases) { kind in
                    Text(kind.title).tag(kind)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, AppDesign.horizontalInset)
            .padding(.vertical, AppDesign.spacing)
            .background(AppDesign.background)
            .accessibilityIdentifier("home-timeline-picker")
        }
        .navigationTitle("ホーム")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("ユーザーを検索", systemImage: "person.crop.circle.badge.magnifyingglass") { searching = true }
                    .accessibilityIdentifier("home-user-search")
            }
        }
        .sheet(isPresented: $searching) {
            HomeUserSearchView(workspace: workspace) { actor in
                searching = false
                workspace.homePath.append(.user(actor))
            }
        }
        .navigationDestination(for: HomeDestination.self) { destination in
            // いちばん上に見えている画面だけが購読・取得する。
            HomeFeedScreen(destination: destination, workspace: workspace,
                           isActive: isActive && workspace.homePath.last == destination, noticesCovered: noticesCovered)
                .safeAreaInset(edge: .top, spacing: 0) { CallBanner(workspace: workspace) }
        }
    }
}

/// 投稿のスレッドと投稿者のページ。
struct HomeFeedScreen: View {
    let route: HomeRoute
    let destinationID: UUID
    let workspace: WorkspaceStore
    let isActive: Bool
    let noticesCovered: Bool
    @State private var store: HomeStore
    @State private var profile: HomeProfileModel

    init(destination: HomeDestination, workspace: WorkspaceStore, isActive: Bool, noticesCovered: Bool = false) {
        let route = destination.route
        self.route = route
        self.destinationID = destination.id
        self.workspace = workspace
        self.isActive = isActive
        self.noticesCovered = noticesCovered
        let feed: HomeFeed = switch route {
        case .post(let id): .thread(id)
        case .user(let actor): .author(actor)
        }
        var initial: HomePost?
        // この画面に渡されたものだけを使う（同じ投稿を重ねて開いても、別の画面の分を取らない）。
        if let handoff = workspace.homePostHandoff, handoff.destination == destination.id { initial = handoff.post }
        let store = HomeStore(client: workspace.client, userID: workspace.user.id, server: workspace.client.serverURL,
                              live: workspace.homeLive, defaults: nil, feed: feed, initial: initial,
                              sharedPending: workspace.homePending)
        store.onExpiredSession = { [weak workspace] in workspace?.onExpiredSession?() }
        store.viewRevision = workspace.homeViewRevision
        var actor = ""
        if case .user(let id) = route { actor = id }
        let profile = HomeProfileModel(actor: actor, workspace: workspace)
        store.onLiveNotified = { [weak profile] in profile?.liveNotified() }
        _profile = State(initialValue: profile)
        _store = State(initialValue: store)
    }

    var body: some View {
        HomeFeedList(store: store, workspace: workspace, isActive: isActive, refreshHeader: { [profile] in await profile.load() },
                     noticesCovered: noticesCovered) {
            if case .user(let actor) = route {
                HomeProfileHeader(actor: actor, workspace: workspace, model: profile, isActive: isActive) {
                    // 見られる投稿が変わるので、読み込んだ履歴を捨てて読み直す（Android と同じ）。
                    // 裏のホームのタイムラインと積んだ画面は捨てるだけにし、見えたときに先頭から取り直す。
                    let revision = workspace.homeFollowChanged()
                    profile.ownRevision = revision
                    store.applyViewRevision(revision, reloadIfActive: false)
                    await store.reloadIfVisible()
                }
            }
        }
        .navigationTitle(route.title)
        .navigationBarTitleDisplayMode(.inline)
        // 受け取ったら捨てる。作り直した画面（タブの切り替えなど）で、編集・削除の前の古い投稿を出さない。
        .onAppear {
            if workspace.homePostHandoff?.destination == destinationID { workspace.homePostHandoff = nil }
        }
    }
}

extension HomeRoute {
    var title: String {
        switch self {
        case .post: "投稿"
        case .user: "ユーザー詳細"
        }
    }
}

/// タイムライン・スレッド・投稿者のページで共有する一覧。取得・先読み・ライブ更新は `HomeStore` が行う。
struct HomeFeedList<Header: View>: View {
    let store: HomeStore
    let workspace: WorkspaceStore
    let isActive: Bool
    /// 引っ張って更新したとき、一覧とあわせて見出し（投稿者のプロフィール）も取り直す。
    var refreshHeader: @MainActor @Sendable () async -> Void = {}
    /// ホームの外の画面が上に重なっているか。重なっている間は通知を既読にしない。
    var noticesCovered = false
    @ViewBuilder let header: Header
    @State private var noticeReader = ViewedNoticeReader()
    @State private var readablePosts: [String: String] = [:]
    @State private var scrolling = false
    @State private var overlayPresented = false
    @State private var newPostsHeight: CGFloat = 0
    @State private var hasAppeared = false
    @State private var renderCache = MessageRenderCache()
    @State private var position = ScrollPosition(idType: String.self)
    @State private var composer: HomeComposerTarget?
    @State private var reactionTarget: HomePost?
    @State private var deleteTarget: HomePost?
    @Environment(\.dismiss) private var dismiss

    private var timeline: Bool { store.feed == .timeline }

    /// 見えている投稿の未読の通知。スクロール中・読み込み中・ほかの画面やシートが重なっている間は既読にしない。
    private var visibleNoticeIDs: Set<String> {
        guard hasAppeared, isActive, !noticesCovered, !scrolling, !store.loading, !store.error, !store.viewportError,
              composer == nil, reactionTarget == nil, deleteTarget == nil, !overlayPresented,
              workspace.presentedSheet == nil, !workspace.calls.showingCall,
              !workspace.showingFiles, !workspace.showingPhotos else { return [] }
        return workspace.inbox.unreadNoticeIDs(visiblePosts: Set(readablePosts.values))
    }

    @ViewBuilder private var feedStatus: some View {
        if store.unavailable {
            ContentUnavailableView("投稿を表示できません", systemImage: "eye.slash")
        } else if store.loading {
            ProgressView("読み込み中…")
        } else if !store.error {
            if timeline {
                ContentUnavailableView("まだ投稿がありません", systemImage: "house",
                                       description: Text("最初の近況をみんなに共有しましょう。"))
            } else {
                ContentUnavailableView("まだ投稿がありません", systemImage: "house")
            }
        }
    }

    var body: some View {
        ScrollView {
            // 見出し（投稿者のプロフィール）は遅延の一覧の外に置き、スクロールで出入りしても取り直さない。
            // 空・読み込み中の表示も見出しに重ならないよう、その下に置く。
            VStack(alignment: .leading, spacing: 0) {
                if !timeline {
                    header
                    if store.posts.isEmpty { feedStatus.frame(maxWidth: .infinity).padding(.vertical, 32) }
                }
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(store.posts, id: \.entryID) { post in
                        VStack(spacing: 0) {
                            HomePostRow(post: post, store: store, workspace: workspace,
                                        renderState: renderCache.state(for: post.entryID), isVisible: isActive,
                                        compose: { composer = $0 }, react: { reactionTarget = $0 },
                                        delete: { deleteTarget = $0 },
                                        coveredTop: store.newPostCount > 0 ? newPostsHeight : 0) { id in
                                readablePosts[post.entryID] = id
                            }
                            Divider()
                        }
                        .id(post.entryID)
                        .onAppear { store.rowAppeared(post) }
                    }
                    if store.hasMore || store.olderError {
                        VStack(spacing: 8) {
                            if store.olderError {
                                Text("タイムラインを取得できませんでした。").font(.subheadline).foregroundStyle(.secondary)
                            }
                            Button(store.loadingOlder ? "読み込み中…" : "過去の投稿を読む") { store.loadOlder() }
                                .disabled(store.loadingOlder || store.refreshing)
                                .accessibilityIdentifier("home-load-older")
                        }
                        .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                        .padding(.vertical, AppDesign.spacing)
                    }
                }
                .scrollTargetLayout()
                .padding(.bottom, timeline ? 72 : 0)
            }
        }
        .scrollPosition($position)
        .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { ids in
            store.viewport(ids, atTop: store.atTop)
            renderCache.retain(visibleIDs: ids, orderedIDs: store.posts.map(\.entryID))
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top < 80
        } action: { _, top in
            store.viewport(store.visibleEntryIDs, atTop: top)
        }
        .background(AppDesign.background.ignoresSafeArea())
        .overlay {
            if timeline, store.posts.isEmpty { feedStatus }
        }
        .overlay(alignment: .top) {
            if store.newPostCount > 0 {
                Button {
                    position.scrollTo(edge: .top)
                    Task { await store.showNewPosts() }
                } label: {
                    Label("新しい投稿を見る（\(store.newPostCount)件）", systemImage: "arrow.up")
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 14).padding(.vertical, 8)
                }
                .buttonStyle(.glassProminent)
                .padding(.top, AppDesign.spacing)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { newPostsHeight = $0 }
                .accessibilityIdentifier("home-new-posts")
            }
        }
        .overlay(alignment: .bottomTrailing) {
            if timeline {
                Button { composer = .new } label: {
                    Image(systemName: "square.and.pencil").font(.title2.weight(.semibold))
                        .frame(width: 56, height: 56)
                }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(.circle)
                .padding(16)
                .accessibilityLabel("投稿を書く")
                .accessibilityIdentifier("home-compose")
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                if timeline { header }
                // 見られない投稿・投稿者は一覧の中で知らせるので、取得の失敗としては出さない。
                if store.error || store.viewportError, !store.unavailable {
                    // 一覧の先頭ではなく上端に固定し、読み進めた位置でも再試行できるようにする。
                    HStack(spacing: 8) {
                        Label("タイムラインを取得できませんでした。", systemImage: "exclamationmark.circle")
                        Button("更新") { Task { await store.retry() } }
                            .accessibilityIdentifier("home-retry")
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, AppDesign.horizontalInset)
                    .padding(.vertical, AppDesign.spacing)
                }
            }
            .background(AppDesign.background)
        }
        .onChange(of: store.timeline) { _, _ in position.scrollTo(edge: .top) }
        // タイムラインで投稿・返信したら、読み直した先頭へ戻る（Web と同じ）。
        .onChange(of: store.scrollToTopRequest) { _, _ in position.scrollTo(edge: .top) }
        .refreshable {
            async let header: Void = refreshHeader()
            await store.reload()
            await header
        }
        .task(id: isActive) {
            guard isActive else { return }
            await store.run()
        }
        .onPreferenceChange(ConversationOverlayPresented.self) { overlayPresented = $0 }
        .onAppear { hasAppeared = true }
        .onScrollPhaseChange { _, phase in scrolling = phase != .idle }
        .onChange(of: visibleNoticeIDs, initial: true) { _, ids in noticeReader.display(ids, in: workspace.inbox) }
        .onDisappear {
            hasAppeared = false
            scrolling = false
            noticeReader.display([], in: workspace.inbox)
            renderCache.cancelLoads()
        }
        // ほかの画面でのフォロー・解除と削除を、この一覧にもすぐ反映する（見えていなければ取得はしない）。
        .onChange(of: workspace.homeViewRevision, initial: true) { _, revision in store.applyViewRevision(revision) }
        .onChange(of: workspace.homeDeletion?.serial) { _, serial in
            guard let postID = workspace.homeDeletion?.postID, serial != store.ownDeletionSerial else { return }
            store.removeLocally(postID: postID)
        }
        .sheet(item: $composer) { target in
            HomeComposerView(workspace: workspace, store: store, target: target)
        }
        .sheet(item: $reactionTarget) { post in
            ReactionPicker(workspace: workspace, includesAccounts: false) { value in
                reactionTarget = nil
                Task { await store.react(to: post, reaction: value, emojiID: nil, remove: false) }
            }
            .presentationDetents([.medium, .large])
            // チャンネルを開く前でも、ワークスペースのスタンプを選べるようにする（端末の控えと 24 時間の鮮度で取り直しを抑える）。
            .task { await workspace.loadEmojis() }
        }
        .confirmationDialog("投稿を削除", isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
                            titleVisibility: .visible, presenting: deleteTarget) { post in
            Button("投稿を削除", role: .destructive) {
                Task {
                    // 開いている投稿を消したら、前の画面へ戻る。
                    guard await store.delete(post) else { return }
                    // この一覧は外し終えたので、自分の通知では取得を止め直さない。
                    store.ownDeletionSerial = workspace.homePostDeleted(post.id)
                    if store.feed == .thread(post.id) { dismiss() }
                }
            }
            Button("キャンセル", role: .cancel) {}
        } message: { _ in
            Text("この公開投稿を削除しますか？Zooの外部に保存されたコピーは残る場合があります。")
        }
    }
}

/// タイムラインの 1 行。Web の投稿カードと同じ並び（返信先・リノートした人・投稿者・本文・引用・添付・リアクション・操作）。
struct HomePostRow: View {
    /// 本文の列の外側の余白（行の左右の余白と、アイコンとの間隔）。添付の画像の最大幅を本文の列に合わせる。
    static let avatarSpacing: CGFloat = 10
    static let galleryOutsets = EdgeInsets(top: 0, leading: AppDesign.horizontalInset + AvatarView.size + avatarSpacing,
                                           bottom: 0, trailing: AppDesign.horizontalInset)
    let post: HomePost
    let store: HomeStore
    let workspace: WorkspaceStore
    let renderState: MessageRenderState
    let isVisible: Bool
    let compose: (HomeComposerTarget) -> Void
    let react: (HomePost) -> Void
    let delete: (HomePost) -> Void
    let coveredTop: CGFloat
    let readablePostChanged: (String?) -> Void
    @State private var measuredPostID: String?
    @State private var appeared = false

    private var server: String { workspace.client.serverURL }
    private var localAvatar: URL? { post.isRemote ? nil : workspace.people[post.user_id]?.avatarURL }
    private var isOpenPost: Bool { store.feed == .thread(post.id) }
    private var own: Bool { post.user_id == workspace.user.id && !post.isRemote }
    private var pending: Bool { store.isBusy(post) }
    /// スレッドの字下げの分も、添付の画像の外側の余白に足す。
    private var galleryOutsets: EdgeInsets {
        var outsets = Self.galleryOutsets
        outsets.leading += indent
        return outsets
    }

    private var indent: CGFloat {
        guard case .thread = store.feed else { return 0 }
        return CGFloat(min(post.tree_depth ?? 0, 6)) * 16
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // スレッドでは返信先が一覧に並ぶので出さない（Web と同じく、タイムラインと投稿者のページで出す）。
            if let parentID = post.parent_id, !store.feed.isThread {
                HomeReplyContext(parentID: parentID, parent: post.parent, workspace: workspace, isVisible: isVisible) {
                    open(.post(parentID))
                }
            }
            if let reposter = post.reposted_by, !reposter.isEmpty {
                Label("\(reposter)さんがリノート", systemImage: "arrow.2.squarepath")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(alignment: .top, spacing: Self.avatarSpacing) {
                Button { open(.user(post.user_id)) } label: {
                    AvatarView(name: post.name, url: post.avatarURL(server: server, localAvatar: localAvatar))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("「\(post.name)」のプロフィールを開く")
                VStack(alignment: .leading, spacing: 6) {
                    header
                    HomePostBody(id: post.entryID, messageID: post.id, content: post.content, emojis: post.emojis, media: post.media,
                                 attachments: post.attachments ?? [], quote: post.quote, channelID: post.channel_id,
                                 createdAt: post.created_at, workspace: workspace, renderState: renderState,
                                 isVisible: isVisible, remoteHost: post.remoteHost, galleryOutsets: galleryOutsets)
                    if let reactions = post.reactions, !reactions.isEmpty {
                        ReactionFlowLayout {
                            ForEach(reactions, id: \.key) { reaction in
                                HomeReactionChip(reaction: reaction, workspace: workspace,
                                                 disabled: pending || (reaction.can_react == false && !reaction.selected)) {
                                    Task {
                                        await store.react(to: post, reaction: reaction.reaction,
                                                          emojiID: reaction.emoji?.image_id, remove: reaction.selected)
                                    }
                                }
                            }
                        }
                    }
                    actions
                    if store.actionErrorPostID == post.id {
                        Text("操作または設定の取得に失敗しました。もう一度お試しください。")
                            .font(.caption).foregroundStyle(.red)
                    }
                    // 確かめる取得が失敗したときだけ出す（取り直しを待っている間は、操作を止めるだけ）。
                    if store.isUnconfirmed(post), !store.isBusyWriting(post.id), store.error || store.viewportError {
                        HStack(spacing: 8) {
                            Text("操作のあとの状態を確かめられませんでした。").font(.caption).foregroundStyle(.red)
                            Button("更新") { Task { await store.refreshAfterWrite() } }
                                .font(.caption)
                        }
                    }
                }
            }
            // 画像の多い返信先だけで画面が埋まっても、返信本体の表示時間には含めない。
            .onGeometryChange(for: String?.self) { [coveredTop, id = post.id] geometry in
                isMessageContentVisible(size: geometry.size, viewport: geometry.bounds(of: .scrollView(axis: .vertical)),
                                        coveredTop: coveredTop) ? id : nil
            } action: { id in
                measuredPostID = id
                if appeared { readablePostChanged(id) }
            }
            .onAppear {
                appeared = true
                // タブから同じ位置へ戻ると、座標が変わらず再計測の通知が届かないことがある。
                readablePostChanged(measuredPostID == post.id ? post.id : nil)
            }
            .onDisappear {
                appeared = false
                readablePostChanged(nil)
            }
        }
        .padding(.leading, AppDesign.horizontalInset + indent)
        .padding(.trailing, AppDesign.horizontalInset)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(isOpenPost ? AppDesign.accentBackground : .clear)
        .accessibilityIdentifier("home-post-\(post.entryID)")
    }

    private func open(_ route: HomeRoute) {
        if case .author(let actor) = store.feed, route == .user(actor) { return }
        let destination = HomeDestination(route: route)
        workspace.homePostHandoff = route == .post(post.id) ? (destination.id, post) : nil
        workspace.homePath.append(destination)
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { headerParts }
            VStack(alignment: .leading, spacing: 2) { headerParts }
        }
    }

    @ViewBuilder private var headerParts: some View {
        // 名前とアカウントからも投稿者のページを開く（Web と同じ）。
        Button { open(.user(post.user_id)) } label: {
            HomeDisplayName(name: post.name, emojis: post.actor_emojis, server: server)
                .font(.subheadline.weight(.semibold))
        }
        .buttonStyle(.plain)
        .accessibilityHint("プロフィールを開きます")
        Button { open(.user(post.user_id)) } label: {
            Text(post.account).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .buttonStyle(.plain)
        .accessibilityHint("プロフィールを開きます")
        HStack(spacing: 6) {
            if let date = post.date {
                // 日時から投稿を開く（Web と同じ）。本文のリンクや MFM の操作を行全体のタップで奪わない。
                Button { open(.post(post.id)) } label: {
                    Text(date, format: .relative(presentation: .numeric)).font(.caption).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .disabled(isOpenPost)
                .accessibilityHint("投稿を開きます")
            }
            HomeVisibilityBadge(visibility: post.visibility ?? "local", federated: post.apub ?? post.isRemote)
            if let channel = post.channel_id, !post.isRemote {
                Button("#\(post.channel_name ?? channel)") {
                    Task { _ = await workspace.openHomeChannelLink(channelID: channel, messageID: post.id) }
                }
                .font(.caption).foregroundStyle(AppDesign.link).lineLimit(1).buttonStyle(.plain)
            }
        }
    }

    private var actions: some View {
        HStack(spacing: 0) {
            actionButton("arrowshape.turn.up.left", count: post.replies ?? 0, label: "返信") {
                compose(.reply(post))
            }
            actionButton("arrow.2.squarepath", count: post.reposts ?? 0,
                         label: post.reposted == true ? "リノートを取り消す" : "リノート",
                         selected: post.reposted == true) {
                Task { await store.toggleRepost(post) }
            }
            .disabled(pending || post.visibility == "followers")
            actionButton("face.smiling", count: post.likes ?? 0, label: "リアクション") { react(post) }
                .disabled(pending)
            Menu {
                if !isOpenPost {
                    Button("投稿を開く", systemImage: "text.bubble") { open(.post(post.id)) }
                }
                if own {
                    Button("投稿を編集", systemImage: "pencil") { compose(.edit(post)) }
                        .disabled(pending)
                    Button("投稿を削除", systemImage: "trash", role: .destructive) { delete(post) }
                        .disabled(pending)
                }
                if post.isRemote, let url = DisplayEmoji.assetURL(post.url) {
                    Link(destination: url) { Label("元の投稿", systemImage: "arrow.up.right.square") }
                }
                Button("本文をコピー", systemImage: "doc.on.doc") { UIPasteboard.general.string = post.content }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("投稿の操作")
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
    }

    private func actionButton(_ symbol: String, count: Int, label: String, selected: Bool = false,
                              action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: symbol)
                if count > 0 { Text(count, format: .number).monospacedDigit() }
            }
            .foregroundStyle(selected ? AppDesign.navigationTint : .secondary)
            .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "\(label) \(count)" : label)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// 本文・引用・添付。返信先の表示と、タイムラインの行で共有する。
struct HomePostBody: View {
    /// 行の識別（リノートは `repost:...`）。
    let id: String
    /// 添付を開くときに使う、実際の投稿の ID。
    var messageID: String? = nil
    let content: String
    let emojis: [HomeEmoji]?
    let media: [HomeMedia]?
    let attachments: [MessageAttachment]
    let quote: HomeQuote?
    let channelID: String?
    let createdAt: String
    let workspace: WorkspaceStore
    let renderState: MessageRenderState
    let isVisible: Bool
    var remoteHost: String? = nil
    var compact = false
    /// 添付の画像の最大幅を、本文の列に合わせるための外側の余白。
    var galleryOutsets = HomePostRow.galleryOutsets

    var body: some View {
        let text = HomePost.body(content, quote: quote)
        VStack(alignment: .leading, spacing: 8) {
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                MessageContentView(message: HomePost.message(id: id, content: text, emojis: emojis, createdAt: createdAt,
                                                             channelID: channelID, attachments: attachments),
                                   workspace: workspace, renderState: renderState, isVisible: isVisible,
                                   showsLinkPreviews: !compact && quote == nil, remoteHost: remoteHost)
                    .font(compact ? .subheadline : .body)
            }
            if let quote { HomeQuoteCard(quote: quote, workspace: workspace, isVisible: isVisible) }
            if !attachments.isEmpty, let channelID {
                MessageAttachmentsView(attachments: attachments, workspace: workspace, renderState: renderState,
                                       channelID: channelID, messageID: messageID ?? id, isVisible: isVisible,
                                       galleryOutsets: galleryOutsets, showMessageActions: {}, messagePressingChanged: { _ in })
            } else if let media, !media.isEmpty {
                HomeMediaGallery(media: media, server: workspace.client.serverURL)
            }
        }
    }
}

private struct HomeReplyContext: View {
    let parentID: String
    let parent: HomeParentPost?
    let workspace: WorkspaceStore
    let isVisible: Bool
    /// 返信先の投稿を開く。見出しの行だけを押せるようにし、本文の画像・添付の操作と重ねない（Web と同じ）。
    var open: (() -> Void)? = nil
    @State private var renderState = MessageRenderState()

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            let name = parent.map { $0.display_name.isEmpty ? $0.user_name : $0.display_name } ?? ""
            let title = Label("\(name.isEmpty ? "投稿" : name)さんに返信", systemImage: "arrowshape.turn.up.left")
                .font(.caption)
            if let open {
                Button(action: open) { title }
                    .buttonStyle(.plain)
                    .accessibilityHint("返信先の投稿を開きます")
            } else {
                title
            }
            if let parent {
                // チャンネルへの投稿への返信では、返信先の添付も出す（添付だけの投稿でも中身がわかるように）。
                HomePostBody(id: "parent-\(parent.id)", messageID: parent.id, content: parent.content, emojis: parent.emojis,
                             media: parent.media, attachments: parent.attachments ?? [], quote: parent.quote,
                             channelID: parent.channel_id, createdAt: "", workspace: workspace, renderState: renderState,
                             isVisible: isVisible, remoteHost: parent.remoteHost, compact: true,
                             galleryOutsets: EdgeInsets(top: 0, leading: AppDesign.horizontalInset + 10, bottom: 0,
                                                        trailing: AppDesign.horizontalInset))
                    .lineLimit(4)
            }
        }
        .foregroundStyle(.secondary)
        .padding(.leading, 10)
        .overlay(alignment: .leading) { Rectangle().fill(Color(.separator)).frame(width: 2) }
        .accessibilityElement(children: .contain)
    }
}

private struct HomeQuoteCard: View {
    let quote: HomeQuote
    let workspace: WorkspaceStore
    let isVisible: Bool
    @State private var renderState = MessageRenderState()

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let post = quote.post {
                let name = post.display_name.isEmpty ? post.user_name : post.display_name
                HStack(spacing: 8) {
                    AvatarView(name: name, url: avatarURL(post), dimension: 24)
                    VStack(alignment: .leading, spacing: 0) {
                        HomeDisplayName(name: name, emojis: post.actor_emojis, server: workspace.client.serverURL)
                            .font(.caption.weight(.semibold))
                        Text("@\(post.user_name)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                HomePostBody(id: "quote-\(post.id)", content: post.content, emojis: post.emojis, media: post.media,
                             attachments: [], quote: nil, channelID: nil, createdAt: post.created_at,
                             workspace: workspace, renderState: renderState, isVisible: isVisible, remoteHost: post.remoteHost, compact: true)
            } else {
                Text("引用元の投稿を表示できません").font(.caption).foregroundStyle(.secondary)
                if quote.local != true, let url = DisplayEmoji.assetURL(quote.uri) {
                    Link("引用元を開く", destination: url).font(.caption).tint(AppDesign.externalLink)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color(.separator)) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("引用元の投稿")
    }

    private func avatarURL(_ post: HomeQuotedPost) -> URL? {
        if post.remote == true {
            return post.avatar?.proxyURL(server: workspace.client.serverURL)
        }
        return DisplayEmoji.assetURL(post.avatar_url, relativeTo: workspace.client.serverURL)
    }
}

/// 連合の投稿とホームの投稿の画像。閲覧注意の画像は、表示を選ぶまで読み込まない。
private struct HomeMediaGallery: View {
    let media: [HomeMedia]
    let server: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // 画像や閲覧注意の有無が変わったら、表示の選択（revealed）を引き継がない。
            ForEach(Array(media.enumerated()), id: \.offset) { offset, item in
                if item.isImage, let url = item.thumbnailURL(server: server) {
                    HomeMediaImage(item: item, url: url)
                        .id("\(offset)|\(item.url)|\(item.is_sensitive == true)")
                } else if let url = item.displayURL(server: server) {
                    Link(destination: url) {
                        Label(item.name?.isEmpty == false ? item.name! : "添付ファイル", systemImage: "paperclip")
                            .font(.subheadline)
                    }
                    .tint(AppDesign.externalLink)
                }
            }
        }
    }
}

private struct HomeMediaImage: View {
    let item: HomeMedia
    let url: URL
    @State private var revealed = false

    private var aspectRatio: CGFloat {
        guard let width = item.width, let height = item.height, width > 0, height > 0 else { return 4 / 3 }
        return min(max(CGFloat(width) / CGFloat(height), 0.5), 3)
    }

    private var hidden: Bool { item.is_sensitive == true && !revealed }

    var body: some View {
        // 枠の大きさを先に決めてから画像を重ねる（画像の縦横比が違っても枠からはみ出さない）。
        Color.clear
            .aspectRatio(aspectRatio, contentMode: .fit)
            .frame(maxWidth: .infinity, maxHeight: 360)
            .overlay {
                if hidden {
                    // 閲覧注意の画像は、表示を選ぶまで読み込まない。
                    ZStack {
                        AppDesign.surface
                        Button("閲覧注意の画像を表示") { revealed = true }
                            .buttonStyle(.bordered)
                    }
                } else {
                    CachedRemoteImage(url: url, policy: .stored) { image in
                        ZStack {
                            AppDesign.surface
                            if let image {
                                image.resizable().scaledToFill()
                            } else {
                                Image(systemName: "photo").font(.title2).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityElement()
                    .accessibilityAddTraits(.isImage)
                    .accessibilityLabel(item.description?.isEmpty == false ? item.description! : (item.name?.isEmpty == false ? item.name! : "画像"))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

private struct HomeReactionChip: View {
    let reaction: HomeReaction
    let workspace: WorkspaceStore
    let disabled: Bool
    let toggle: () -> Void

    var body: some View {
        let glyph = ReactionGlyph(emoji: reaction.glyph, message: nil, workspace: workspace)
        Button(action: toggle) {
            HStack(spacing: 4) {
                glyph
                Text(reaction.count, format: .number).font(.caption.bold().monospacedDigit())
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .foregroundStyle(reaction.selected ? AppDesign.selectionForeground : .primary)
            .background(reaction.selected ? AppDesign.selectionBackground : AppDesign.surface, in: Capsule())
            .overlay { Capsule().strokeBorder(reaction.selected ? AppDesign.navigationTint : Color(.separator), lineWidth: 1) }
            .frame(minHeight: AppDesign.minimumControlSize)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(glyph.label)
        .accessibilityValue(reaction.selected ? "\(reaction.count)件、自分も付けています" : "\(reaction.count)件")
    }
}

/// 公開範囲（と連合の有無）。Web の `ActivityPubBadge` と同じ区分。
private struct HomeVisibilityBadge: View {
    let visibility: String
    let federated: Bool

    private var audience: (symbol: String, label: String) {
        switch visibility {
        case "local": ("house", "ローカルのみ")
        case "unlisted": ("house", "ホーム")
        case "followers": ("lock", "フォロワー限定")
        default: ("globe", "パブリック")
        }
    }

    var body: some View {
        HStack(spacing: 2) {
            if federated { Image(systemName: "point.3.connected.trianglepath.dotted") }
            Image(systemName: audience.symbol)
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(federated ? "ActivityPub・\(audience.label)" : audience.label)
    }
}

/// 投稿者の表示名。`actor_emojis` にある `:名前:` を画像にする（Web の `ActivityPubText` と同じ）。
struct HomeDisplayName: View {
    let name: String
    let emojis: [HomeEmoji]?
    let server: String
    @ScaledMetric(relativeTo: .subheadline) private var emojiSize: CGFloat = 18

    private enum Part: Hashable {
        case text(String)
        case emoji(String, URL)
    }

    private var parts: [Part] {
        var urls: [String: URL] = [:]
        for emoji in emojis ?? [] {
            let code = emoji.name.hasPrefix(":") && emoji.name.hasSuffix(":") && emoji.name.count > 2
                ? String(emoji.name.dropFirst().dropLast()) : emoji.name
            if let url = DisplayEmoji.assetURL(emoji.path, relativeTo: server) { urls[code] = url }
        }
        guard !urls.isEmpty else { return [.text(name)] }
        var result: [Part] = []
        var rest = Substring(name)
        while let start = rest.firstIndex(of: ":") {
            let after = rest.index(after: start)
            guard let end = rest[after...].firstIndex(of: ":") else { break }
            let code = String(rest[after..<end])
            if let url = urls[code] {
                if start > rest.startIndex { result.append(.text(String(rest[..<start]))) }
                result.append(.emoji(code, url))
                rest = rest[rest.index(after: end)...]
            } else {
                result.append(.text(String(rest[...start])))
                rest = rest[after...]
            }
        }
        if !rest.isEmpty { result.append(.text(String(rest))) }
        return result
    }

    var body: some View {
        let parts = parts
        if parts.count == 1, case .text(let text) = parts[0] {
            Text(text).lineLimit(1)
        } else {
            HStack(spacing: 0) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    switch part {
                    case .text(let text): Text(text).lineLimit(1)
                    case .emoji(let code, let url):
                        CachedRemoteImage(url: url) { image in
                            if let image { image.resizable().scaledToFit() } else { Text(":\(code):").lineLimit(1) }
                        }
                        .frame(height: emojiSize)
                    }
                }
            }
            .lineLimit(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(name)
        }
    }
}
