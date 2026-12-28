import SwiftUI

@MainActor
final class MessageActionSheet: Identifiable {
    let id = UUID()
    let store: ConversationStore
    let message: Message
    let parentID: String?
    let canOpenThread: Bool
    let wasComposing: Bool
    var replyRequested = false

    init(store: ConversationStore, message: Message, parentID: String?, canOpenThread: Bool,
         wasComposing: Bool) {
        self.store = store
        self.message = message
        self.parentID = parentID
        self.canOpenThread = canOpenThread
        self.wasComposing = wasComposing
    }

    func finish(in workspace: WorkspaceStore) {
        if replyRequested, parentID == nil {
            workspace.openThread(message.id, in: store, focusComposer: store.canPost)
        } else if (replyRequested || wasComposing), store.canPost {
            workspace.composerFocusRequest = ComposerFocusRequest(channelID: store.channel.id, parentID: parentID)
        }
    }
}

struct MessageActionsView: View {
    let store: ConversationStore
    let workspace: WorkspaceStore
    let message: Message
    let canOpenThread: Bool
    let reply: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var page = Page.actions
    @State private var editingMessage: Message?
    @State private var confirmingDelete = false
    @ScaledMetric(relativeTo: .body) private var stampSize: CGFloat = 44

    private enum Page { case actions, reactions, edit, forward }
    private var currentMessage: Message? { store.message(id: message.id) }
    private var canRetainEditor: Bool { store.active && !store.blocked && currentMessage?.user_id == store.userID }
    /// 暗号化に切り替える前の平文のメッセージは、編集させない（サーバーも拒否する）。
    private var canEdit: Bool { canDelete && currentMessage?.e2eeLegacy != true }
    /// 削除は、旧平文の自分のメッセージでもできる（制限は編集だけ）。
    private var canDelete: Bool { store.canPost && canRetainEditor }
    private var canCopyLinks: Bool { store.active && !store.blocked && currentMessage != nil }
    private var forwardURL: URL? {
        workspace.forwardURL(in: store, messageID: message.id)
    }
    private func copyLink(thread: Bool) {
        guard canCopyLinks, let current = currentMessage,
              let url = MessageLink.url(serverURL: workspace.client.serverURL, channelID: store.channel.id,
                messageID: thread ? nil : current.id, threadID: thread ? (current.parent_id ?? current.id) : current.parent_id) else { return }
        UIPasteboard.general.string = url.absoluteString
        dismiss()
    }
    private var detents: Set<PresentationDetent> {
        if dynamicTypeSize.isAccessibilitySize || page == .edit || page == .forward { return [.large] }
        if page == .reactions { return [.medium, .large] }
        let actionsHeight: CGFloat = 56 + (forwardURL == nil ? 0 : 48) + (canCopyLinks ? 96 : 0)
        let height = actionsHeight + (store.canPost ? stampSize + 12 : 0) + (canOpenThread ? 96 : 0)
        return [.height(height + (currentMessage?.content.isEmpty == false ? 48 : 0) + (canDelete ? 98 : 0)), .large]
    }

    var body: some View {
        Group {
            switch page {
            case .actions: actions
            case .reactions: ReactionPicker(workspace: workspace, select: react)
            case .forward:
                if let forwardURL, let currentMessage {
                    ForwardForm(workspace: workspace, store: store, message: currentMessage, url: forwardURL,
                                back: { page = .actions }, done: { dismiss() })
                }
            case .edit:
                if let editingMessage { EditMessageView(store: store, message: editingMessage) }
            }
        }
        .presentationDetents(detents)
        .presentationDragIndicator(.visible)
        .alert("メッセージを削除しますか？", isPresented: $confirmingDelete) {
            Button("削除", role: .destructive) {
                Task { if await store.delete(message) { dismiss() } }
            }
            .disabled(store.mutationInProgress || !canDelete)
            Button("キャンセル", role: .cancel) {}
        }
        .onChange(of: store.canReact(to: message.id)) { _, allowed in
            if page == .reactions && !allowed { page = .actions }
        }
        .onChange(of: canRetainEditor) { _, allowed in
            if !allowed {
                if page == .edit { page = .actions }
                confirmingDelete = false
            }
        }
        .onChange(of: forwardURL) { _, url in
            if url == nil && page == .forward { page = .actions }
        }
        .onChange(of: store.accessGeneration) { _, _ in
            if page == .edit || page == .forward { page = .actions }
            confirmingDelete = false
        }
    }

    private func react(_ emoji: String) {
        guard store.canReact(to: message.id) else { return }
        dismiss()
        Task { await store.toggleReaction(messageID: message.id, emoji: emoji) }
    }

    private var actions: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if store.mutationInProgress { ProgressView("変更を保存しています…") }
                if let error = store.actionError { Text(error).foregroundStyle(.red) }
                if store.canPost {
                    stampBar
                        .disabled(!store.canReact(to: message.id))
                }

                if canOpenThread {
                    Button(action: reply) {
                        VStack(spacing: 6) {
                            Image(systemName: "bubble.left").font(.title2)
                            Text(store.canPost ? "返信する" : "スレッドを表示").font(.subheadline.bold())
                        }
                        .frame(maxWidth: .infinity, minHeight: 76)
                        .padding(.vertical, 4)
                        .background(AppDesign.surface, in: .rect(cornerRadius: 16))
                    }
                    .accessibilityIdentifier("message-action-reply")
                }

                VStack(spacing: 0) {
                    if currentMessage?.content.isEmpty == false {
                        Button {
                            if let current = store.message(id: message.id), !current.content.isEmpty {
                                UIPasteboard.general.string = current.content
                            }
                            dismiss()
                        } label: { actionLabel("メッセージをコピー", icon: "document.on.document") }
                            .accessibilityIdentifier("message-action-copy")
                    }
                    if forwardURL != nil {
                        Button { page = .forward } label: { actionLabel("メッセージを転送…", icon: "arrowshape.turn.up.right") }
                            .accessibilityIdentifier("message-action-forward")
                    }
                    if canCopyLinks {
                        Button { copyLink(thread: false) } label: { actionLabel("メッセージリンクをコピー", icon: "link") }
                            .accessibilityIdentifier("message-action-copy-link")
                        Button { copyLink(thread: true) } label: { actionLabel("スレッドリンクをコピー", icon: "bubble.left.and.bubble.right") }
                            .accessibilityIdentifier("message-action-copy-thread-link")
                    }
                    if canEdit {
                        Button {
                            guard let current = store.message(id: message.id) else { dismiss(); return }
                            editingMessage = current
                            page = .edit
                        } label: { actionLabel("メッセージを編集", icon: "pencil") }
                            .accessibilityIdentifier("message-action-edit")
                    }
                    if canDelete {
                        if canEdit { Divider() }
                        Button(role: .destructive) { confirmingDelete = true } label: { actionLabel("メッセージを削除", icon: "trash") }
                            .foregroundStyle(.red)
                            .disabled(store.mutationInProgress)
                            .accessibilityIdentifier("message-action-delete")
                    }
                }
            }
            .buttonStyle(.plain)
            .padding(.horizontal, AppDesign.horizontalInset)
            .padding(.top, 26)
            .padding(.bottom, 12)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private var stampBar: some View {
        let groups = store.reactions(for: message.id)
        let choices = quickStamps(groups)
        let size = max(44, stampSize)
        return HStack(spacing: 6) {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(choices, id: \.self) { emoji in
                        let glyph = ReactionGlyph(emoji: emoji, message: message, workspace: workspace)
                        let selected = groups.contains { $0.emoji == emoji && $0.isMine }
                        Button { react(emoji) } label: {
                            glyph
                                .padding(4)
                                .frame(width: size * 1.4, height: size)
                                .background(selected ? AppDesign.selectionBackground : AppDesign.surface, in: Capsule())
                                .overlay { if selected { Capsule().strokeBorder(AppDesign.navigationTint) } }
                                .contentShape(Capsule())
                        }
                        .disabled(store.isReactionPending(messageID: message.id, emoji: emoji))
                        .accessibilityLabel(glyph.label)
                        .accessibilityHint(selected ? "スタンプを取り消します" : "スタンプを付けます")
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("message-action-quick-\(emoji)")
                    }
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            Button { page = .reactions } label: {
                Image(systemName: "face.smiling.inverse")
                    .font(.title2)
                    .overlay(alignment: .topTrailing) {
                        Image(systemName: "plus.circle.fill")
                            .font(.caption.bold()).symbolRenderingMode(.palette)
                            .foregroundStyle(.primary, AppDesign.surface)
                            .offset(x: 4, y: -2)
                    }
                    .frame(width: size * 1.4, height: size)
                    .background(AppDesign.surface, in: Capsule())
                    .contentShape(Capsule())
            }
            .accessibilityLabel("スタンプを追加")
            .accessibilityIdentifier("message-action-more-reactions")
        }
    }

    private func quickStamps(_ groups: [ReactionGroup]) -> [String] {
        let registered = [("草", "kusa"), ("わかる", "wakaru"), ("はい", "hai"),
                          ("いいえ", "iie"), ("かなしい", "kanashii"), ("なるほど", "naruhodo")]
            .compactMap { name, alias in
                (workspace.emoji(for: ":\(name):") ?? workspace.emoji(for: ":\(alias):")).map { ":\($0.name):" }
            }
        let existing = groups.filter { !$0.emoji.hasPrefix("apub:") }.map(\.emoji)
        return workspace.recentEmojis.choices(fallback: existing + registered + ["👍", "❤️", "🎉", "😊", "😢", "👏"],
                                            canonical: store.canonicalEmoji)
    }

    private func actionLabel(_ title: LocalizedStringKey, icon: String) -> some View {
        HStack(spacing: AppDesign.spacing) {
            Image(systemName: icon).font(.body).frame(width: 24)
            Text(title)
        }
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct ForwardForm: View {
    let workspace: WorkspaceStore
    let store: ConversationStore
    let message: Message
    let url: URL
    let back: () -> Void
    let done: () -> Void
    @State private var search = ""
    @State private var selectedID: String?
    @State private var comment = ""
    @State private var sending = false
    @State private var failed = false
    @State private var requestID = UUID()

    private var content: String { MessageLinks.forwardContent(url: url, comment: comment) }
    private var destinations: [Channel] { workspace.channels.filter { workspace.canForward(to: $0) } }

    var body: some View {
        NavigationStack {
            if let channel = destinations.first(where: { $0.id == selectedID }) {
                Form {
                    Section("転送先") {
                        Label(workspace.name(for: channel), systemImage: channel.symbol)
                    }
                    Section {
                        MessageEmbedContent(workspace: workspace, channel: store.channel, linked: message)
                        TextField("コメントを追加（任意）", text: $comment, axis: .vertical).lineLimit(3...8)
                            .accessibilityIdentifier("forward-comment")
                        if let warm = MentionInput.warmForwardComment(comment) {
                            Button { comment = warm } label: {
                                Label("温かいメンション · Zoo 内だけに通知", systemImage: "bell.slash")
                            }
                            .accessibilityIdentifier("forward-warm-mention")
                        }
                        if !store.validContent(content) { Text("リンクを含めて40,000文字以内で入力してください。").foregroundStyle(.red) }
                        if failed { Text("転送できませんでした。もう一度お試しください。").foregroundStyle(.red) }
                        Button {
                            guard !sending else { return }
                            sending = true
                            Task { await send(to: channel) }
                        } label: {
                            Label(sending ? "転送中…" : "転送する", systemImage: "arrowshape.turn.up.right")
                        }
                        .disabled(!store.validContent(content))
                        .accessibilityIdentifier("forward-send")
                    }
                }
                .disabled(sending)
                .navigationTitle("メッセージを転送")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("転送先を変更") { selectedID = nil }.disabled(sending) } }
            } else {
                List(destinations.filter { search.isEmpty || workspace.name(for: $0).localizedCaseInsensitiveContains(search) }) { channel in
                    Button { selectedID = channel.id } label: {
                        Label(workspace.name(for: channel), systemImage: channel.symbol)
                    }.accessibilityIdentifier("forward-destination-" + channel.id)
                }
                .overlay { if destinations.isEmpty { Text("転送できるチャンネルまたはDMがありません") } }
                .navigationTitle("転送先")
                .searchable(text: $search, prompt: "チャンネルまたはメンバーを検索")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("戻る", action: back) } }
            }
        }
        .interactiveDismissDisabled(sending)
        .onChange(of: selectedID) { _, _ in requestID = UUID(); failed = false }
        .onChange(of: content) { _, _ in requestID = UUID(); failed = false }
    }

    private func send(to channel: Channel) async {
        defer { sending = false }
        do {
            _ = try await workspace.forward(in: store, messageID: message.id, to: channel.id,
                                            comment: comment, requestID: requestID)
            if workspace.active { done() }
        } catch ZooError.expiredSession {
            workspace.onExpiredSession?()
        } catch {
            failed = true
        }
    }
}
