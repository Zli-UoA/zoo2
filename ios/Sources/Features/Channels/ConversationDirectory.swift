import SwiftUI

struct ConversationDirectory: View {
    let workspace: WorkspaceStore
    let directMessages: Bool
    /// iPhone のチャンネルの一覧。DM のタブがないので、Android と同じく DM も下の「DM」の欄に出す。
    var includesDirectMessages = false
    var isSidebar = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var search = ""
    @State private var unreadOnly = false
    @State private var pinnedExpanded = true
    @State private var listExpanded = true
    @State private var directMessagesExpanded = true
    @State private var openingSelfDirectMessage = false

    /// 自分自身との DM（メモ用）がまだなければ、作成用の行を常に出す。押すと作って開く（作成は遅延）。
    private var showsSelfDirectMessageRow: Bool {
        guard directMessages || includesDirectMessages, workspace.directoryReady, !unreadOnly else { return false }
        let me = workspace.selfPerson
        let title = "\(me.name)（自分）"
        guard search.isEmpty || title.localizedStandardContains(search) else { return false }
        return !workspace.channels.contains {
            $0.isSelfDM(userID: me.id) && $0.archive_at == nil && workspace.joinedChannelIDs.contains($0.id)
        }
    }

    private var showsThreadIndex: Bool {
        !directMessages && workspace.selectedTab == .channels && (isSidebar || workspace.channelPath.isEmpty) && scenePhase == .active
    }

    private var canReopenChannel: Bool { !isSidebar && !directMessages && workspace.resumableChannel != nil }

    private var visible: [Channel] {
        guard workspace.pinsReady else { return [] }
        return workspace.channels.filter {
            ($0.is_dm == directMessages || (includesDirectMessages && $0.is_dm)) && $0.archive_at == nil && (workspace.joinedChannelIDs.contains($0.id) || workspace.pinnedChannelIDs.contains($0.id)) &&
            (!unreadOnly || workspace.unread.contains($0.id)) &&
            (search.isEmpty || workspace.name(for: $0).localizedStandardContains(search) ||
             ($0.description ?? "").localizedStandardContains(search))
        }
    }

    var body: some View {
        AppList {
            if let error = workspace.error, !workspace.loading || workspace.hasLoaded {
                Label(error, systemImage: "wifi.exclamationmark")
            }
            let channels = visible
            if showsSelfDirectMessageRow, !includesDirectMessages { selfDirectMessageRow }
            if channels.isEmpty && !showsSelfDirectMessageRow && workspace.directoryReady {
                Group {
                    if !search.isEmpty { ContentUnavailableView.search(text: search) }
                    else if unreadOnly { ContentUnavailableView("未読の会話はありません", systemImage: "checkmark.circle") }
                    else if directMessages {
                        ContentUnavailableView {
                            Label("DMはまだありません", systemImage: "bubble.left.and.bubble.right")
                        } actions: { Button("DMを始める") { workspace.presentedSheet = .createDirectMessage } }
                    } else {
                        ContentUnavailableView {
                            Label("参加中のチャンネルはありません", systemImage: "number")
                        } actions: { Button("チャンネルを探す") { workspace.presentedSheet = .browseChannels } }
                    }
                }
                .listRowSeparator(.hidden)
            }
            let pinned = workspace.pinnedChannelIDs.compactMap { id in channels.first { $0.id == id } }
            let unpinned = channels.filter { !workspace.pinnedChannelIDs.contains($0.id) }
            let listed = includesDirectMessages ? unpinned.filter { !$0.is_dm } : unpinned
            let directs = includesDirectMessages ? unpinned.filter(\.is_dm) : []
            if !pinned.isEmpty {
                channelSection("ピン留め", id: "pinned", channels: pinned, isExpanded: $pinnedExpanded)
            }
            if !listed.isEmpty {
                channelSection("一覧", id: "list", channels: listed, isExpanded: $listExpanded)
            }
            if includesDirectMessages, !directs.isEmpty || showsSelfDirectMessageRow {
                channelSection("DM", id: "direct-messages", channels: directs, isExpanded: $directMessagesExpanded,
                               selfRow: showsSelfDirectMessageRow)
            }
            if let error = workspace.pinsError {
                Text(error).font(.caption).foregroundStyle(.secondary)
            }
            if !directMessages {
                ChannelThreadPagination(store: workspace.threads)
                    .listRowSeparator(.hidden)
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .overlay {
            if workspace.directoryLoading {
                ProgressView("読み込み中…")
                    .accessibilityIdentifier("directory-loading")
            }
        }
        .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { drag in
            guard canReopenChannel, drag.translation.width < -80,
                  abs(drag.translation.height) < abs(drag.translation.width) * 0.5 else { return }
            withAnimation(.snappy) { workspace.reopenLastChannel() }
        }, including: canReopenChannel ? .all : .subviews)
        .accessibilityActions {
            if canReopenChannel, let channel = workspace.resumableChannel {
                Button("前のチャンネルを開く：\(workspace.name(for: channel))") { workspace.reopenLastChannel() }
            }
        }
        .navigationTitle(directMessages ? "DM" : "チャンネル")
        .navigationBarTitleDisplayMode(isSidebar ? .inline : .large)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if let error = workspace.pinUpdateError {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.caption).foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                        .background(.regularMaterial)
                }
                if let error = workspace.readUpdateError {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.caption).foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                        .background(.regularMaterial)
                        .accessibilityIdentifier("channel-read-error")
                }
            }
        }
        .refreshable {
            await workspace.refresh()
            await workspace.loadPins()
            if !directMessages { await workspace.loadThemeTopics() }
            await workspace.calls.refreshActiveCalls()
            if showsThreadIndex { await workspace.threads.refresh() }
        }
        .task(id: showsThreadIndex) { if showsThreadIndex { await workspace.threads.run() } }
        // DM の相手のステータスにあるカスタム・アカウントの絵文字を、画像で出せるようにする。
        .task { await workspace.loadStatusEmojis() }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("未読のみ", systemImage: unreadOnly ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle") {
                    unreadOnly.toggle()
                }.accessibilityValue(unreadOnly ? "有効" : "無効")
            }
        }
        .appSearch(text: $search, prompt: directMessages ? "DMを検索" : includesDirectMessages ? "チャンネル・DMを検索" : "チャンネルを検索",
                   identifier: "conversation") {
            if directMessages {
                Button("新しいDM", systemImage: "square.and.pencil") { workspace.presentedSheet = .createDirectMessage }
                    .accessibilityIdentifier("new-dm")
            } else {
                Menu("チャンネルの操作", systemImage: "plus") {
                    Button("チャンネルを探す", systemImage: "magnifyingglass") { workspace.presentedSheet = .browseChannels }
                    Button("チャンネルを作成", systemImage: "number") { workspace.presentedSheet = .createChannel }
                    if includesDirectMessages {
                        Button("新しいDM", systemImage: "square.and.pencil") { workspace.presentedSheet = .createDirectMessage }
                            .accessibilityIdentifier("new-dm")
                    }
                }.accessibilityIdentifier("new-conversation")
            }
        }
    }

    private var selfDirectMessageRow: some View {
        Button { openSelfDirectMessage() } label: {
            HStack(spacing: 12) {
                PresenceAvatar(person: workspace.selfPerson, workspace: workspace)
                Text("\(workspace.selfPerson.name)（自分）").foregroundStyle(AppDesign.readConversationForeground)
                if let emoji = workspace.selfPerson.status(at: workspace.statusNow)?.emoji, !emoji.isEmpty {
                    StatusEmojiView(emoji: emoji, workspace: workspace)
                }
                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(openingSelfDirectMessage)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
        .accessibilityHint("自分だけのメモ用のDMを開きます")
        .accessibilityIdentifier("self-direct-message")
    }

    private func openSelfDirectMessage() {
        guard !openingSelfDirectMessage else { return }
        openingSelfDirectMessage = true
        Task {
            defer { openingSelfDirectMessage = false }
            await workspace.openSelfDirectMessage()
        }
    }

    private func channelSection(_ title: LocalizedStringKey, id: String, channels: [Channel],
                                isExpanded: Binding<Bool>, selfRow: Bool = false) -> some View {
        let expanded = isExpanded.wrappedValue || !search.isEmpty
        return Section {
            Button {
                withAnimation(.snappy) { isExpanded.wrappedValue.toggle() }
            } label: {
                HStack {
                    Text(title)
                    Spacer()
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.caption.weight(.semibold))
                        .accessibilityHidden(true)
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color(.secondaryLabel))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!search.isEmpty)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(expanded ? "展開中" : "折り畳み中")
            .accessibilityIdentifier("channel-section-\(id)")
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12))
            if expanded {
                if selfRow { selfDirectMessageRow }
                // ピン留めと DM はフォルダに分けない（Web・Android と同じ）。
                if id == "list", !directMessages, !workspace.themeTopics.isEmpty {
                    ForEach(themeTopicFolders(channels, topics: workspace.themeTopics)) { entry in
                        switch entry {
                        case .channel(let channel): channelRows([channel])
                        case .folder(let topic, let children): themeTopicFolder(topic, channels: children)
                        }
                    }
                } else {
                    channelRows(channels)
                }
            }
        }
        .listSectionSeparator(.hidden)
    }

    /// テーマトピック（カテゴリ）のフォルダ。閉じていても、未読のチャンネルと開いているチャンネルは出す（Web・Android と同じ）。
    @ViewBuilder
    private func themeTopicFolder(_ topic: ThemeTopic, channels: [Channel]) -> some View {
        let open = workspace.themeTopicFolders.isOpen(topic.prefix) || !search.isEmpty
        let unread = channels.contains { workspace.unread.contains($0.id) }
        let openChannelID = workspace.path.first?.channelID
        let shown = open ? channels : channels.filter { workspace.unread.contains($0.id) || $0.id == openChannelID }
        Button {
            withAnimation(.snappy) { workspace.themeTopicFolders.setOpen(topic.prefix, !open) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "folder")
                    .font(.body.weight(.medium)).foregroundStyle(.secondary)
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(width: AvatarView.size, height: AvatarView.size)
                    .background(AppDesign.surface, in: Circle())
                    .accessibilityHidden(true)
                Text(topic.name)
                    .fontWeight(unread ? .semibold : .regular)
                    .foregroundStyle(unread ? AppDesign.unreadConversationForeground : AppDesign.readConversationForeground)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: open ? "chevron.down" : "chevron.right")
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!search.isEmpty)
        .accessibilityAddTraits(.isHeader)
        .accessibilityLabel(unread ? "\(topic.name)、未読あり" : topic.name)
        .accessibilityValue(open ? "展開中" : "折り畳み中")
        .accessibilityIdentifier("theme-topic-\(topic.prefix)")
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
        channelRows(shown, indent: Self.folderIndent)
    }

    /// フォルダの中のチャンネルを、フォルダのアイコンの幅の半分だけ右へ下げる。
    private static let folderIndent: CGFloat = 20

    @ViewBuilder
    private func channelLink(_ channel: Channel) -> some View {
        if isSidebar {
            Button { workspace.addAndOpen(channel, joined: false) } label: {
                channelLabel(channel).contentShape(Rectangle())
            }
                .buttonStyle(.plain)
                .listRowBackground(workspace.path.first?.channelID == channel.id ? AppDesign.selectionBackground
                                   : (colorScheme == .dark ? AppDesign.background : nil))
                .accessibilityAddTraits(workspace.path.first?.channelID == channel.id ? .isSelected : [])
        } else {
            NavigationLink(value: ChatRoute.channel(channel.id)) { channelLabel(channel) }
        }
    }

    private func channelLabel(_ channel: Channel) -> some View {
        HStack(spacing: 12) {
            if let peer = workspace.directMessagePeer(for: channel) {
                PresenceAvatar(person: peer, workspace: workspace, channelID: channel.id)
            } else {
                Image(systemName: channel.symbol)
                    .font(.body.weight(.medium)).foregroundStyle(.secondary)
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(width: AvatarView.size, height: AvatarView.size)
                    .background(AppDesign.surface, in: Circle())
            }
            // 一覧は名前だけを出す。チャンネルの説明はチャンネル詳細で見る。
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(workspace.name(for: channel))
                    .fontWeight(workspace.unread.contains(channel.id) ? .semibold : .regular)
                    .foregroundStyle(isSidebar && workspace.path.first?.channelID == channel.id
                                     ? AppDesign.selectionForeground
                                     : workspace.unread.contains(channel.id)
                                        ? AppDesign.unreadConversationForeground : AppDesign.readConversationForeground)
                // 1 対 1 の DM（自分とのメモを含む）は、相手のステータスの絵文字を名前の横に出す。
                if let emoji = workspace.directMessagePeer(for: channel)?.status(at: workspace.statusNow)?.emoji, !emoji.isEmpty {
                    StatusEmojiView(emoji: emoji, workspace: workspace)
                }
                if channel.is_dm, channel.encrypted == true {
                    Image(systemName: "lock.shield")
                        .font(.caption).foregroundStyle(.secondary)
                        .fixedSize()
                        .accessibilityLabel("暗号化された会話")
                }
            }
            Spacer(minLength: 4)
            let participantCount = workspace.calls.participantCount(in: channel.id)
            if participantCount > 0 {
                CallCountLabel(count: participantCount)
                    .accessibilityLabel("通話中")
                    .accessibilityValue("\(participantCount)人が参加中")
                    .accessibilityIdentifier("channel-active-call-\(channel.id)")
            }
            if workspace.unread.contains(channel.id) {
                Circle().fill(.tint).frame(width: 8, height: 8).accessibilityLabel("未読")
                    .accessibilityIdentifier("channel-unread-\(channel.id)")
            }
        }
    }

    private func channelRows(_ channels: [Channel], indent: CGFloat = 0) -> some View {
        ForEach(channels) { channel in
            channelLink(channel)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 10, leading: 12 + indent, bottom: 10, trailing: 12))
                .accessibilityIdentifier("channel-\(channel.id)")
                .contextMenu {
                    if !channel.is_dm, channel.encrypted != true {
                        Button("すべて既読にする", systemImage: "checkmark.circle") {
                            Task { await workspace.markChannelRead(channel) }
                        }
                        .disabled(!workspace.unread.contains(channel.id) || workspace.markingReadChannelIDs.contains(channel.id))
                        .accessibilityIdentifier("mark-channel-read-\(channel.id)")
                    }
                    ChannelPinButton(channel: channel, workspace: workspace)
                    ChannelLinkCopyButton(channel: channel, serverURL: workspace.client.serverURL)
                }
                .accessibilityHint(!channel.is_dm && channel.encrypted != true
                    ? "長押しで既読への変更、ピン留め、リンクのコピーができます" : "長押しでピン留めやリンクのコピーができます")
            if !channel.is_dm, channel.encrypted != true {
                ChannelThreadRows(store: workspace.threads, channelID: channel.id, indent: indent) { parentID in
                    workspace.openListedThread(parentID, in: channel)
                }
                .listRowSeparator(.hidden)
            }
        }
    }
}
