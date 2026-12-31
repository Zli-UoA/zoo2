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
    let noticesCovered: Bool
    @State private var noticeReader = ViewedNoticeReader()
    @State private var readablePosts: [String: String] = [:]
    @State private var scrolling = false
    @State private var profilePost: HomePost?
    @State private var overlayPresented = false
    @State private var newPostsHeight: CGFloat = 0
    @State private var hasAppeared = false

    private var visibleNoticeIDs: Set<String> {
        guard hasAppeared, isActive, !noticesCovered, !scrolling, !store.loading, !store.error, !store.viewportError,
              profilePost == nil, !overlayPresented, workspace.presentedSheet == nil, !workspace.calls.showingCall,
              !workspace.showingFiles, !workspace.showingPhotos else { return [] }
        return workspace.inbox.unreadNoticeIDs(visiblePosts: Set(readablePosts.values))
    }

    @State private var renderCache = MessageRenderCache()
    @State private var position = ScrollPosition(idType: String.self)

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(store.posts, id: \.entryID) { post in
                    VStack(spacing: 0) {
                        HomePostRow(post: post, workspace: workspace,
                                    renderState: renderCache.state(for: post.entryID), isVisible: isActive,
                                    openProfile: { profilePost = post }, coveredTop: store.newPostCount > 0 ? newPostsHeight : 0) { id in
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
                        Button(store.loadingOlder ? "読み込み中…" : "過去の投稿を読む") { Task { await store.send(action: .loadOlder) } }
                            .disabled(!store.canRequestOlder)
                            .accessibilityIdentifier("home-load-older")
                    }
                    .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                    .padding(.vertical, AppDesign.spacing)
                }
            }
            .scrollTargetLayout()
        }
        .sheet(item: $profilePost) { post in
            RemoteProfileSheet(post: post, workspace: workspace).id(post.user_id)
        }
        .scrollPosition($position)
        .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { ids in
            store.viewport(ids, atTop: store.atTop)
            renderCache.retain(visibleIDs: ids, orderedIDs: store.posts.map(\.entryID))
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top < 80
        } action: { _, top in
            store.viewport(store.posts.isEmpty ? [] : visibleIDsFallback, atTop: top)
        }
        .background(AppDesign.background.ignoresSafeArea())
        .overlay {
            if store.posts.isEmpty {
                if store.loading {
                    ProgressView("読み込み中…")
                } else if !store.error {
                    ContentUnavailableView("まだ投稿がありません", systemImage: "house",
                                           description: Text("最初の近況をみんなに共有しましょう。"))
                }
            }
        }
        .overlay(alignment: .top) {
            if store.newPostCount > 0 {
                Button {
                    position.scrollTo(edge: .top)
                    Task { await store.send(action: .showNewPosts) }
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
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Picker("タイムライン", selection: Binding(get: { store.timeline }, set: { value in
                    position.scrollTo(edge: .top)
                    Task { await store.send(action: .select(value)) }
                })) {
                    ForEach(HomeTimelineKind.allCases) { kind in
                        Text(kind.title).tag(kind)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, AppDesign.horizontalInset)
                .padding(.vertical, AppDesign.spacing)
                .accessibilityIdentifier("home-timeline-picker")
                if store.error || store.viewportError {
                    // 一覧の先頭ではなく上端に固定し、読み進めた位置でも再試行できるようにする。
                    HStack(spacing: 8) {
                        Label("タイムラインを取得できませんでした。", systemImage: "exclamationmark.circle")
                        Button("更新") { Task { await store.send(action: .retry) } }
                            .accessibilityIdentifier("home-retry")
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, AppDesign.horizontalInset)
                    .padding(.bottom, AppDesign.spacing)
                }
            }
            .background(AppDesign.background)
        }
        .refreshable { await store.send(action: .reload) }
        .navigationTitle("ホーム")
        .navigationBarTitleDisplayMode(.inline)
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
    }

    /// 先頭からの移動だけを伝えるときは、直前に見えていた行をそのまま使う。
    private var visibleIDsFallback: [String] { store.visibleEntryIDs }
}

/// シートごとに一度だけ取得する。取得は SwiftUI の task 内で待ち、閉じたときのキャンセルを通信に伝える。
@Observable @MainActor
final class RemoteProfileLoader {
    private(set) var account: RemoteAccount?
    private(set) var failed = false
    private var loading = false

    func load(_ fetch: @MainActor () async throws -> RemoteAccount) async {
        guard !Task.isCancelled, !loading, account == nil, !failed else { return }
        loading = true
        defer { loading = false }
        do {
            let result = try await fetch()
            if !Task.isCancelled { account = result }
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }
}

private struct RemoteProfileSheet: View {
    let post: HomePost
    let workspace: WorkspaceStore
    @State private var profile = RemoteProfileLoader()
    @State private var renderState = MessageRenderState()
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: AppDesign.spacing) {
                    if let account = profile.account {
                        let name = account.display_name.isEmpty ? account.user_name : account.display_name
                        AvatarView(name: name, url: account.avatar?.proxyURL(server: workspace.client.serverURL), dimension: 56)
                        HomeDisplayName(name: name, emojis: account.emojis, server: workspace.client.serverURL)
                            .font(.headline)
                        Text("@\(account.user_name)@\(post.remoteHost ?? "")").foregroundStyle(.secondary)
                            .accessibilityIdentifier("remote-profile-handle")
                        if !account.summary.isEmpty {
                            MessageContentView(message: HomePost.message(id: account.id, content: account.summary, emojis: account.emojis,
                                                                         createdAt: "", channelID: nil),
                                               workspace: workspace, renderState: renderState, isVisible: true,
                                               showsLinkPreviews: false, remoteHost: post.remoteHost)
                        }
                    } else if profile.failed {
                        Text("プロフィールを読み込めませんでした")
                    } else {
                        ProgressView()
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(AppDesign.horizontalInset)
            }
            .navigationTitle("プロフィール")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("閉じる") { dismiss() } }
            .task(id: post.user_id) {
                await profile.load { try await workspace.client.remoteAccount(actor: post.user_id) }
            }
        }
    }
}

/// タイムラインの 1 行。Web の投稿カードと同じ並び（返信先・リノートした人・投稿者・本文・引用・添付・リアクション・件数）。
struct HomePostRow: View {
    /// 本文の列の外側の余白（行の左右の余白と、アイコンとの間隔）。添付の画像の最大幅を本文の列に合わせる。
    static let avatarSpacing: CGFloat = 10
    static let galleryOutsets = EdgeInsets(top: 0, leading: AppDesign.horizontalInset + AvatarView.size + avatarSpacing,
                                           bottom: 0, trailing: AppDesign.horizontalInset)
    let post: HomePost
    let workspace: WorkspaceStore
    let renderState: MessageRenderState
    let isVisible: Bool
    let openProfile: () -> Void
    let coveredTop: CGFloat
    let readablePostChanged: (String?) -> Void
    @State private var measuredPostID: String?
    @State private var appeared = false

    private var server: String { workspace.client.serverURL }
    private var localAvatar: URL? { post.isRemote ? nil : workspace.people[post.user_id]?.avatarURL }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let parentID = post.parent_id {
                HomeReplyContext(parentID: parentID, parent: post.parent, workspace: workspace, isVisible: isVisible)
            }
            if let reposter = post.reposted_by, !reposter.isEmpty {
                Label("\(reposter)さんがリノート", systemImage: "arrow.2.squarepath")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(alignment: .top, spacing: Self.avatarSpacing) {
                AvatarView(name: post.name, url: post.avatarURL(server: server, localAvatar: localAvatar))
                VStack(alignment: .leading, spacing: 6) {
                    if post.isRemote {
                        Button(action: openProfile) { header }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("home-profile-" + post.user_id)
                    } else {
                        header
                    }
                    HomePostBody(id: post.entryID, messageID: post.id, content: post.content, emojis: post.emojis, media: post.media,
                                 attachments: post.attachments ?? [], quote: post.quote, channelID: post.channel_id,
                                 createdAt: post.created_at, workspace: workspace, renderState: renderState,
                                 isVisible: isVisible, remoteHost: post.remoteHost)
                    if let reactions = post.reactions, !reactions.isEmpty {
                        ReactionFlowLayout {
                            ForEach(reactions, id: \.key) { reaction in
                                HomeReactionChip(reaction: reaction, workspace: workspace)
                            }
                        }
                    }
                    counts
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
        .padding(.horizontal, AppDesign.horizontalInset)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("home-post-\(post.entryID)")
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { headerParts }
            VStack(alignment: .leading, spacing: 2) { headerParts }
        }
    }

    @ViewBuilder private var headerParts: some View {
        HomeDisplayName(name: post.name, emojis: post.actor_emojis, server: server)
            .font(.subheadline.weight(.semibold))
        Text(post.account).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        HStack(spacing: 6) {
            if let date = post.date {
                Text(date, format: .relative(presentation: .numeric)).font(.caption).foregroundStyle(.secondary)
            }
            HomeVisibilityBadge(visibility: post.visibility ?? "local", federated: post.apub ?? post.isRemote)
            if let channel = post.channel_id, !post.isRemote {
                Text("#\(post.channel_name ?? channel)").font(.caption).foregroundStyle(AppDesign.link).lineLimit(1)
            }
        }
    }

    private var counts: some View {
        HStack(spacing: 24) {
            countLabel("arrowshape.turn.up.left", post.replies ?? 0, "返信")
            countLabel("arrow.2.squarepath", post.reposts ?? 0, "リノート")
                .foregroundStyle(post.reposted == true ? AppDesign.navigationTint : .secondary)
            countLabel("face.smiling", post.likes ?? 0, "リアクション")
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.top, 2)
    }

    private func countLabel(_ symbol: String, _ count: Int, _ title: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
            if count > 0 { Text(count, format: .number).monospacedDigit() }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title) \(count)件")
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
    @State private var renderState = MessageRenderState()

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            let name = parent.map { $0.display_name.isEmpty ? $0.user_name : $0.display_name } ?? ""
            Label("\(name.isEmpty ? "投稿" : name)さんに返信", systemImage: "arrowshape.turn.up.left")
                .font(.caption)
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
        .accessibilityElement(children: .combine)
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

    var body: some View {
        let glyph = ReactionGlyph(emoji: reaction.glyph, message: nil, workspace: workspace)
        HStack(spacing: 4) {
            glyph
            Text(reaction.count, format: .number).font(.caption.bold().monospacedDigit())
        }
        .padding(.horizontal, 8).padding(.vertical, 4)
        .foregroundStyle(reaction.selected ? AppDesign.selectionForeground : .primary)
        .background(reaction.selected ? AppDesign.selectionBackground : AppDesign.surface, in: Capsule())
        .overlay { Capsule().strokeBorder(reaction.selected ? AppDesign.navigationTint : Color(.separator), lineWidth: 1) }
        .accessibilityElement(children: .ignore)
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
