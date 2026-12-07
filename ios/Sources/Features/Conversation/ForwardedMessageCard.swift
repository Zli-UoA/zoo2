import SwiftUI

struct ForwardedMessageCard: View {
    let sourceID: String
    let workspace: WorkspaceStore
    let isVisible: Bool
    let canReadNotice: Bool
    let onRead: () -> Void
    @State private var onScreen = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let active = isVisible && onScreen && scenePhase == .active
        let canRecord = canReadNotice && active && workspace.forwardedMessages.isResolved(sourceID)
        VStack(alignment: .leading, spacing: AppDesign.spacing) {
            switch workspace.forwardedMessages.state(for: sourceID) {
            case .loading:
                Label("転送元を読み込み中", systemImage: "clock")
            case .failed:
                Button("転送元を再読み込み", systemImage: "arrow.clockwise") { workspace.forwardedMessages.retry(sourceID) }
            case .resolved(.deleted):
                Label("転送元のメッセージは削除されました", systemImage: "trash")
            case .resolved(.unavailable):
                unavailable
            case .resolved(.message(let source)):
                if let channel = workspace.channels.first(where: { $0.id == source.message.channel_id }),
                   workspace.linkChannelEncrypted(channel) || channel.deleted_at != nil {
                    unavailable
                } else {
                    ForwardSourceView(source: source, workspace: workspace, active: active)
                }
            }
        }
        .font(.subheadline)
        .padding(AppDesign.spacing)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppDesign.surface, in: RoundedRectangle(cornerRadius: 8))
        .onScrollVisibilityChange(threshold: 0.01) { onScreen = $0 }
        .onGeometryChange(for: Bool.self) { geometry in
            canRecord && isMessageContentVisible(size: geometry.size, viewport: geometry.bounds(of: .scrollView(axis: .vertical)))
        } action: { if $0 { onRead() } }
        .task(id: active) {
            if active { await workspace.forwardedMessages.watch(sourceID) }
        }
    }

    private var unavailable: some View {
        Label("転送元のメッセージを表示できません", systemImage: "lock")
    }
}

private struct ForwardSourceView: View {
    let source: ForwardSource
    let workspace: WorkspaceStore
    let active: Bool
    @State private var renderState = MessageRenderState()

    var body: some View {
        let message = source.message
        let author = message.display_data?.author ?? workspace.people[message.user_id]
        Button {
            Task { _ = await workspace.openMessage(channelID: message.channel_id, messageID: message.id, threadID: message.parent_id) }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Label(author?.name ?? "不明なユーザー", systemImage: "arrowshape.turn.up.right").fontWeight(.semibold)
                    if let date = message.date {
                        Text(date, format: .dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text(source.channelLabel(for: workspace.user.id) + (message.parent_id == nil ? " への投稿" : " のスレッドへの投稿"))
                    .font(.caption).foregroundStyle(AppDesign.link)
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("forward-source-" + message.id)
        if case .cards(let cards) = MessageLinks.bodySource(message) {
            MessageCardsView(cards: cards, messageID: message.id)
        } else if !MessageLinks.isEncryptedRow(message), let document = MessageComponents.parse(message.components) {
            // 転送元の応答（`ResolvedForwardMessage`）にアプリの添付（`app_attachments`）はなく、Web も同じなので、`attachment://` のファイルは出さない。
            // 本文を隠すフラグがなければ、本文の後ろに部品を出す。部品の操作は転送元では出さない（アプリの ID を渡さない）。
            if !document.hidesContent, !message.content.isEmpty {
                MessageContentView(message: message, workspace: workspace, renderState: renderState,
                                   isVisible: active, showsLinkPreviews: false)
            }
            ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: active,
                              identifier: "forward-components-" + message.id)
        } else if MessageLinks.hidesBody(message) {
            Text("アプリのメッセージ")
        } else if !message.content.isEmpty {
            MessageContentView(message: message, workspace: workspace, renderState: renderState,
                               isVisible: active, showsLinkPreviews: false)
        }
        ForEach(message.display_data?.attachments ?? []) { attachment in
            Label(attachment.file_name, systemImage: "paperclip")
        }
        if source.hasForwards { Text("元の投稿に転送メッセージがあります").foregroundStyle(.secondary) }
    }
}
