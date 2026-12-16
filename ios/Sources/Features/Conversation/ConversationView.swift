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
    @State private var showingThreadDetails = false
    @State private var overlayPresented = false
    @State private var threadStore: ThreadDetailsStore?
    @State private var threadActionError: String?
    @State private var threadActionApplied = false
    @State private var threadActionPartial = false
    /// 開いた時点で、親投稿の返信数が 0 と確定していたか（確定していなければ nil）。
    @State private var threadWasEmptyOnOpen: Bool?
    @Environment(\.scenePhase) private var scenePhase

    private var parentID: String? {
        if case .thread(_, let parent, _) = route { return parent }
        return nil
    }

    /// 開いているスレッドの最新の返信の作成日時。過去の返信を読み込んでも変わらず、新着で進む。
    private var latestThreadReplyAt: String? {
        guard let parentID else { return nil }
        return store.messages.lazy.filter { $0.parent_id == parentID }.map(\.created_at).max()
    }

    private var isVisible: Bool { workspace.path.last == route }

    private var focusComposerOnAppear: Bool {
        if case .thread(_, _, true) = route { return true }
        return false
    }

    private var threadUnavailable: Bool {
        guard let parentID else { return false }
        return store.blocked ||
            (!store.loading && !store.showingCachedMessages && store.syncError == nil && store.message(id: parentID) == nil)
    }

    var body: some View {
        VStack(spacing: 0) {
            if store.channel.encrypted == true && !store.supportsEncryption {
                ContentUnavailableView("暗号化された会話", systemImage: "lock.shield",
                                       description: Text("この iOS 版では暗号化された会話をまだ開けません。対応済みの Zoo クライアントをご利用ください。"))
            } else {
                if store.channel.encrypted == true, let e2ee = workspace.e2ee, !e2ee.isReady {
                    EncryptionUnlockBanner(e2ee: e2ee) { workspace.presentedSheet = .encryption }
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
                            noticesCovered: showingThreadDetails || overlayPresented,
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
        .toolbar(removing: parentID == nil ? .title : nil)
        .onChange(of: workspace.composerFocusRequest?.id, initial: true) { _, _ in
            consumeFocusRequest()
        }
        .toolbar {
            if parentID == nil {
                // 戻るスワイプ中も詳細ボタンと通話ボタンが重ならないよう、同じツールバー項目に置く。
                ToolbarItem(placement: .topBarTrailing) {
                    HStack(spacing: AppDesign.spacing) {
                        channelDetailsButton
                        if isVisible && composerFocused {
                            dismissKeyboardButton
                                .labelStyle(.iconOnly)
                                .buttonStyle(.glass)
                                .buttonBorderShape(.circle)
                                .controlSize(.large)
                        } else if store.canCall && !composerFocused {
                            ChannelCallButton(store: workspace.calls, channel: store.channel)
                                .glassEffect(.regular.interactive(), in: Capsule())
                        } else {
                            Spacer().frame(width: AppDesign.minimumControlSize)
                        }
                    }
                    .frame(width: navigationContentWidth.map { width in
                        // 左右のバー余白と、戻るボタンからの間隔を確保する。
                        let barMargin: CGFloat = 20
                        return max(0, width - 2 * barMargin - AppDesign.minimumControlSize - AppDesign.spacing)
                    })
                }
                .sharedBackgroundVisibility(.hidden)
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
                    if let threadStore, let headerAction = threadStore.headerAction {
                        Button(headerAction.title) {
                            composerFocused = false
                            Task {
                                await threadStore.change(headerAction.action, joinAfterReopen: headerAction.joinsAfterReopen)
                                // 再Openだけ成功して参加に失敗した場合も、状態を読み直したうえで理由を示す。
                                if let message = threadStore.error {
                                    threadActionApplied = threadStore.lastChangeApplied
                                    threadActionPartial = threadStore.partiallyReopened
                                    threadActionError = message
                                }
                            }
                        }
                        .disabled(threadStore.loading || threadStore.pending != nil)
                        .accessibilityIdentifier(headerAction.identifier)
                    } else if threadStore?.isArchived == true {
                        Text("アーカイブ済み").font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("thread-archived-label")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("スレッドの操作", systemImage: "ellipsis") {
                        Button("参加状況と参加者", systemImage: "person.2") {
                            composerFocused = false
                            showingThreadDetails = true
                        }
                        .disabled(!store.active || store.blocked)
                        .accessibilityIdentifier("show-thread-details")
                        Button("スレッドリンクをコピー", systemImage: "link") {
                            guard store.active, !store.blocked,
                                  let url = MessageLink.url(serverURL: workspace.client.serverURL, channelID: store.channel.id, threadID: parentID) else { return }
                            UIPasteboard.general.string = url.absoluteString
                        }
                        .disabled(!store.active || store.blocked)
                        .accessibilityIdentifier("copy-thread-link")
                    }
                    .accessibilityIdentifier("thread-link-actions")
                }
            }
            if parentID != nil, isVisible && composerFocused {
                ToolbarItem(placement: .topBarTrailing) { dismissKeyboardButton }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                // アプリの一時の返信（あなただけに表示）。前面の会話（チャンネルとスレッド）に、同じチャンネル宛てのものを出す。
                if isVisible { AppEphemeralView(channelID: store.channel.id, workspace: workspace) }
                if let notice = threadStore?.sendNotice {
                    Text(notice).font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.top, 6)
                        .accessibilityIdentifier("thread-send-notice")
                }
                ComposerView(store: store, workspace: workspace, parentID: parentID, focused: $composerFocused)
            }
        }
        .onPreferenceChange(ConversationOverlayPresented.self) { overlayPresented = $0 }
        // 返信の送信で自動参加・再Openされるため、開いたとき・前面に戻ったとき・返信が増えたとき・詳細を閉じたときに読み直す。
        // 対象スレッドの返信数・チャンネルへの参加状態が変わったときだけ読む（無関係な投稿では取得しない）。
        .task(id: "\(scenePhase == .active)|\(store.isPublicPreview)|\(showingThreadDetails)") {
            guard let parentID, scenePhase == .active, !showingThreadDetails else { return }
            if threadStore?.threadID != parentID {
                threadStore = ThreadDetailsStore(threadID: parentID, conversation: store, workspace: workspace,
                                                 includesParticipants: false)
            }
            threadStore?.resume()
            if threadWasEmptyOnOpen == nil, store.message(id: parentID) != nil {
                threadWasEmptyOnOpen = store.replyCount(to: parentID) == 0
            }
            await threadStore?.load()
        }
        .onDisappear { threadStore?.stop() }
        // 参加状態が変わるのは、自分の送信（自動参加・再Open）のあと、と、他人の新着返信（個別メンションによる自動参加・
        // アーカイブ済みの再Open）のとき。履歴の読み込みでは最新の返信が変わらないので、取得しない。
        .onChange(of: store.sending.isEmpty) { _, idle in
            guard idle, scenePhase == .active, !showingThreadDetails else { return }
            threadStore?.requestReload()
        }
        // 親投稿が後から届く（リンクから開いた）場合も、届いた時点の返信数が 0 件かどうかを記録する。
        .onChange(of: parentID.flatMap { store.message(id: $0) } != nil) { _, loaded in
            guard loaded, threadWasEmptyOnOpen == nil, let parentID else { return }
            threadWasEmptyOnOpen = store.replyCount(to: parentID) == 0
        }
        .onChange(of: latestThreadReplyAt) { old, new in
            // 既存の返信の初回の読み込み（nil から日時へ）は取得済みなので省く。開いたときに返信が 0 件と確定していた
            // スレッドへ届いた最初の返信は、読み直す。
            guard new != nil, new != old, old != nil || threadWasEmptyOnOpen == true,
                  scenePhase == .active, !showingThreadDetails else { return }
            threadStore?.requestReload()
        }
        .alert(threadActionApplied ? "操作は反映されました" : threadActionPartial ? "再Openしましたが、参加できませんでした" : "スレッドを更新できませんでした", isPresented: Binding(
            get: { threadActionError != nil },
            set: { if !$0 { threadActionError = nil } }
        )) {
            Button("OK", role: .cancel) { threadActionError = nil }
        } message: { Text(threadActionError ?? "") }
        .sheet(isPresented: $showingThreadDetails) {
            if let parentID { ThreadDetailsView(threadID: parentID, conversation: store, workspace: workspace) }
        }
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

    private var channelDetailsButton: some View {
        let memberSummary = workspace.channelMembers[store.channel.id].map { "\($0.count)人のメンバー" }
        return Button { composerFocused = false; workspace.presentedSheet = .channelDetails(store.channel) } label: {
            ViewThatFits(in: .vertical) {
                ChannelHeaderLabel(channel: store.channel, title: workspace.name(for: store.channel),
                                   summary: memberSummary ?? "チャンネル詳細")
                ChannelHeaderLabel(channel: store.channel, title: workspace.name(for: store.channel), summary: nil)
            }
            .padding(.horizontal, 16)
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

    private var dismissKeyboardButton: some View {
        Button("キーボードを閉じる", systemImage: "keyboard.chevron.compact.down") {
            composerFocused = false
        }
        .accessibilityIdentifier("dismiss-composer-keyboard")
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
