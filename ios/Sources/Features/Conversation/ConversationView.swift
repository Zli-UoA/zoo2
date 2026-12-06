import CoreText
import SwiftUI

struct ConversationOverlayPresented: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}

struct ConversationView: View {
    @Bindable var store: ConversationStore
    let workspace: WorkspaceStore
    let route: ChatRoute
    @State private var composerFocused = false
    @State private var didRequestInitialFocus = false
    @State private var threadDidAppear = false
    @State private var navigationContentWidth: CGFloat?
    @State private var callButtonWidth = AppDesign.minimumControlSize
    @State private var overlayPresented = false
    @State private var threadMembership: ThreadMembershipModel?
    @State private var showingParticipants = false
    @State private var confirmingThreadLeave = false
    @State private var threadActionError: String?
    @Environment(\.scenePhase) private var scenePhase

    private var parentID: String? {
        if case .thread(_, let parent, _) = route { return parent }
        return nil
    }

    private var isVisible: Bool { workspace.path.last == route }

    private var focusComposerOnAppear: Bool {
        if case .thread(_, _, true) = route { return true }
        return false
    }

    @ViewBuilder
    private var threadMembershipActions: some View {
        if let detail = threadMembership?.detail {
            let canOperate = workspace.joinedChannelIDs.contains(store.channel.id) && store.channel.archive_at == nil &&
                store.channel.deleted_at == nil && !store.blocked && detail.can_participate && detail.root_deleted != true
            if canOperate {
                if detail.archived {
                    Button("スレッドを再開", systemImage: "arrow.uturn.backward") { performThread(.unarchive) }
                        .accessibilityIdentifier("thread-unarchive")
                } else if detail.joined {
                    Button("スレッドから退出", systemImage: "rectangle.portrait.and.arrow.right") { confirmingThreadLeave = true }
                        .accessibilityIdentifier("thread-leave")
                } else {
                    Button("スレッドに参加", systemImage: "plus.bubble") { performThread(.join) }
                        .accessibilityIdentifier("thread-join")
                }
            }
            Button("参加者（\(detail.participant_count ?? detail.participants?.count ?? 0)人）", systemImage: "person.2") {
                showingParticipants = true
            }
            .disabled(detail.participants == nil)
            .accessibilityIdentifier("thread-participants")
        }
    }

    private func runThreadMembership() async {
        guard isVisible, let parentID else { return }
        let model: ThreadMembershipModel
        if let existing = threadMembership, existing.rootID == parentID { model = existing }
        else {
            model = ThreadMembershipModel(client: workspace.client, channelID: store.channel.id, rootID: parentID)
            model.onExpiredSession = { [weak workspace] in workspace?.report(ZooError.expiredSession) }
            threadMembership = model
        }
        await model.run()
    }

    private func performThread(_ operation: ThreadOperation) {
        guard let model = threadMembership else { return }
        Task {
            if await model.perform(operation) { await workspace.threads.refresh() }
            else if let message = model.error { threadActionError = message }
        }
    }

    private var threadUnavailable: Bool {
        guard let parentID else { return false }
        return store.blocked ||
            (!store.loading && !store.showingCachedMessages && store.syncError == nil && store.message(id: parentID) == nil)
    }

    var body: some View {
        let memberSummary = workspace.channelMembers[store.channel.id].map { "\($0.count)人のメンバー" }
        VStack(spacing: 0) {
            if store.channel.encrypted == true && !store.supportsEncryption {
                ContentUnavailableView("暗号化された会話", systemImage: "lock.shield",
                                       description: Text("この iOS 版では暗号化された会話をまだ開けません。対応済みの Zoo クライアントをご利用ください。"))
            } else {
                if store.channel.encrypted == true, let e2ee = workspace.e2ee, !e2ee.isReady {
                    EncryptionUnlockBanner(e2ee: e2ee) { workspace.presentedSheet = .encryption }
                }
                if parentID != nil, threadMembership?.detail?.archived == true {
                    Label("このスレッドはアーカイブ済みです。", systemImage: "archivebox")
                        .font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 8)
                        .accessibilityIdentifier("thread-archived-banner")
                }
                if let summary = store.recipientSummary {
                    VStack(alignment: .leading, spacing: 6) {
                        if !summary.added.isEmpty {
                            Label("前回の送信から、配布先に加わった人：" + summary.added.map(store.displayName).joined(separator: "、"),
                                  systemImage: "person.badge.plus").font(.caption)
                        }
                        if !summary.undeliverable.isEmpty {
                            Label(store.recipientWarning, systemImage: "exclamationmark.shield").font(.caption.bold())
                            ForEach(summary.undeliverable, id: \.userID) { entry in
                                Text("・\(store.displayName(entry.userID))：\(ConversationStore.reasonText(entry.reason))").font(.caption)
                            }
                        }
                    }
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(.orange.opacity(0.12))
                    .accessibilityIdentifier("encryption-recipients-notice")
                }
                if store.isDowngraded() {
                    Label(MessageEncryptionError.downgraded.localizedDescription, systemImage: "exclamationmark.shield")
                        .font(.caption).padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        .background(.red.opacity(0.12))
                        .accessibilityIdentifier("encryption-downgraded-banner")
                }
                if let error = store.syncError ?? store.reactionSyncError ?? store.attachmentSyncError {
                    HStack {
                        Label(error, systemImage: "wifi.exclamationmark").font(.caption)
                        Spacer()
                        Button("再試行") { store.retryAccess() }.font(.caption.bold())
                    }.padding(12).background(.orange.opacity(0.12))
                }
                MessageList(store: store, workspace: workspace, parentID: parentID, isVisible: isVisible,
                            noticesCovered: overlayPresented,
                            focusComposerOnAppear: focusComposerOnAppear,
                            composerFocused: $composerFocused) { id in
                    if parentID == nil {
                        workspace.openThread(id, in: store, focusComposer: store.canPost)
                    } else {
                        composerFocused = store.canPost
                    }
                }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { navigationContentWidth = $0 }
        // 暗号化チャンネルは、開いたとき、鍵が届いたとき、解錠したときに、配布先の要約を読み直す。
        .task(id: "\(store.channel.id)|\(store.channel.encrypted == true)|\(store.sending.isEmpty)|\(workspace.e2ee?.revision ?? 0)|\(workspace.e2ee?.isReady == true)") {
            await store.refreshRecipientSummary()
        }
        .background(AppDesign.background.ignoresSafeArea())
        .navigationTitle(parentID == nil ? workspace.name(for: store.channel) : "スレッド")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: isVisible && parentID != nil) { await runThreadMembership() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, isVisible { Task { await threadMembership?.refresh() } }
        }
        .onChange(of: store.sending.isEmpty) { _, idle in
            // 自分の返信や、送信時の自動再参加で、参加状態が変わる。
            if idle, isVisible { Task { await threadMembership?.refresh() } }
        }
        .sheet(isPresented: $showingParticipants) {
            if let detail = threadMembership?.detail { ThreadParticipantsView(detail: detail) }
        }
        .confirmationDialog("スレッドから退出しますか？", isPresented: $confirmingThreadLeave, titleVisibility: .visible) {
            Button("退出", role: .destructive) { performThread(.leave) }
        } message: {
            Text("このスレッドの通知を終了します。チャンネルには引き続き参加します。")
        }
        .alert("操作に失敗しました", isPresented: Binding(get: { threadActionError != nil }, set: { if !$0 { threadActionError = nil } })) {
            Button("閉じる", role: .cancel) {}
        } message: {
            Text(threadActionError ?? "")
        }
        .onChange(of: workspace.composerFocusRequest?.id, initial: true) { _, _ in
            consumeFocusRequest()
        }
        .toolbar {
            if parentID == nil {
                ToolbarItem(placement: .principal) {
                    Button { composerFocused = false; workspace.presentedSheet = .channelDetails(store.channel) } label: {
                        ViewThatFits(in: .vertical) {
                            ChannelHeaderLabel(channel: store.channel, title: workspace.name(for: store.channel),
                                               summary: memberSummary ?? "チャンネル詳細")
                            ChannelHeaderLabel(channel: store.channel, title: workspace.name(for: store.channel), summary: nil)
                        }
                        .padding(.leading, 16)
                        .padding(.trailing, 16)
                        // タイトル欄自身は内容幅へ縮むため、本文の安全領域内の幅から左右のボタンと余白を引く。
                        .frame(width: navigationContentWidth.map { width in
                            max(0, width - (AppDesign.minimumControlSize + 16 + 12)
                                - (max(AppDesign.minimumControlSize, callButtonWidth) + 16 + 12))
                        })
                        .frame(height: AppDesign.minimumControlSize)
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .foregroundStyle(.primary)
                    .tint(.primary)
                    .accessibilityLabel("\(workspace.name(for: store.channel))の詳細")
                    .accessibilityValue(memberSummary ?? "")
                    .accessibilityIdentifier("channel-details")
                }
            } else {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 2) {
                        Text("スレッド").font(.headline)
                        Text(store.channel.is_dm ? workspace.name(for: store.channel) : "#\(workspace.name(for: store.channel))")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            .accessibilityIdentifier("thread-channel-name")
                    }
                }
            }
            if let parentID {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("スレッドの操作", systemImage: "ellipsis") {
                        Button("スレッドリンクをコピー", systemImage: "link") {
                            guard store.active, !store.blocked,
                                  let url = MessageLink.url(serverURL: workspace.client.serverURL, channelID: store.channel.id, threadID: parentID) else { return }
                            UIPasteboard.general.string = url.absoluteString
                        }
                        .disabled(!store.active || store.blocked)
                        .accessibilityIdentifier("copy-thread-link")
                        threadMembershipActions
                    }
                    .accessibilityIdentifier("thread-link-actions")
                }
            }
            if parentID == nil, store.canCall, !composerFocused {
                ToolbarItem(placement: .topBarTrailing) {
                    ChannelCallButton(store: workspace.calls, channel: store.channel)
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { callButtonWidth = $0 }
                }
            }
            if isVisible && composerFocused {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("キーボードを閉じる", systemImage: "keyboard.chevron.compact.down") {
                        composerFocused = false
                    }
                    .accessibilityIdentifier("dismiss-composer-keyboard")
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ComposerView(store: store, workspace: workspace, parentID: parentID, focused: $composerFocused)
        }
        .onPreferenceChange(ConversationOverlayPresented.self) { overlayPresented = $0 }
        .background {
            if focusComposerOnAppear {
                ThreadAppearanceObserver {
                    threadDidAppear = true
                    requestInitialFocus()
                }
                .frame(width: 0, height: 0)
            }
        }
        .onDisappear { composerFocused = false }
        .onChange(of: isVisible && store.canPost) { _, allowed in
            if !allowed { composerFocused = false }
            requestInitialFocus()
            consumeFocusRequest()
        }
        .onChange(of: isVisible && parentID == nil ? store.focusedThreadID : nil, initial: true) { _, target in
            if let target { workspace.openThread(target, in: store, focusComposer: false) }
        }
        .onChange(of: isVisible && threadUnavailable, initial: true) { _, unavailable in
            if unavailable { workspace.closeThread(route) }
        }
    }
    private func consumeFocusRequest() {
        guard let request = workspace.composerFocusRequest, isVisible, store.canPost,
              request.channelID == store.channel.id, request.parentID == parentID else { return }
        composerFocused = true
        workspace.composerFocusRequest = nil
    }

    private func requestInitialFocus() {
        guard focusComposerOnAppear, threadDidAppear, isVisible, store.canPost, !didRequestInitialFocus else { return }
        didRequestInitialFocus = true
        composerFocused = true
    }

}

private struct ChannelHeaderLabel: View {
    let channel: Channel
    let title: String
    let summary: String?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(dynamicTypeSize))
        let preferredTitle = UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traits)
        let titleFont = summary == nil
            ? preferredTitle.withSize(preferredTitle.pointSize * min(1, AppDesign.minimumControlSize / preferredTitle.lineHeight))
            : preferredTitle
        if let summary {
            let summaryFont = UIFont.preferredFont(forTextStyle: .caption1, compatibleWith: traits)
            let firstBounds = glyphBounds(title, font: titleFont)
            let lastBounds = glyphBounds(summary, font: summaryFont)
            ChannelHeaderGlyphLayout(firstBounds: firstBounds, lastBounds: lastBounds) {
                Image(systemName: channel.symbol)
                    .resizable().scaledToFit().accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).font(Font(titleFont)).lineLimit(1)
                        .offset(x: -firstBounds.minX)
                    Text(summary).font(Font(summaryFont)).foregroundStyle(.secondary).lineLimit(1)
                        .offset(x: -lastBounds.minX)
                }
            }
        } else {
            Text(title).font(Font(titleFont)).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func glyphBounds(_ text: String, font: UIFont) -> CGRect {
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [.font: font]))
        // 行高の余白を含めず、実際に描かれる文字の範囲へアイコンを合わせる。
        return CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
    }
}

private struct ChannelHeaderGlyphLayout: Layout {
    let firstBounds: CGRect
    let lastBounds: CGRect
    private let iconScale: CGFloat = 0.8

    private func geometry(proposal: ProposedViewSize, subviews: Subviews) -> (text: ViewDimensions, top: CGFloat, height: CGFloat) {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        let text = subviews[1].dimensions(in: ProposedViewSize(width: width, height: nil))
        let top = text[.firstTextBaseline] - firstBounds.maxY
        let bottom = text[.lastTextBaseline] - lastBounds.minY
        return (text, top, max(0, bottom - top))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let layout = geometry(proposal: proposal, subviews: subviews)
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
            ?? (layout.height * iconScale + AppDesign.spacing + layout.text.width)
        return CGSize(width: width, height: layout.text.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let layout = geometry(proposal: ProposedViewSize(width: bounds.width, height: bounds.height), subviews: subviews)
        let iconSize = layout.height * iconScale
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY + layout.top + (layout.height - iconSize) / 2), anchor: .topLeading,
                          proposal: ProposedViewSize(width: iconSize, height: iconSize))
        subviews[1].place(at: CGPoint(x: bounds.minX + iconSize + AppDesign.spacing, y: bounds.minY), anchor: .topLeading,
                          proposal: ProposedViewSize(width: max(0, bounds.width - iconSize - AppDesign.spacing),
                                                     height: layout.text.height))
    }
}
