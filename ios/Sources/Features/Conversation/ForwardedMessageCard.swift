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
        let state = workspace.forwardedMessages.state(for: sourceID)
        Group {
            switch state {
            case .loading:
                Label("リンク先を読み込み中", systemImage: "clock")
            case .failed:
                Button("転送元を再読み込み", systemImage: "arrow.clockwise") { workspace.forwardedMessages.retry(sourceID) }
            case .resolved(.deleted), .resolved(.unavailable):
                unavailable
            case .resolved(.message(let source)):
                let message = source.message
                if let channel = workspace.channels.first(where: { $0.id == message.channel_id && $0.deleted_at == nil }),
                   !workspace.linkChannelEncrypted(channel) {
                    Button {
                        Task { _ = await workspace.openMessage(channelID: channel.id, messageID: message.id, threadID: message.parent_id) }
                    } label: {
                        MessageEmbedContent(workspace: workspace, channel: channel, linked: message, hasForwards: source.hasForwards)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("forward-source-" + message.id)
                } else {
                    unavailable
                }
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(LinkCardStyle(target: .forward(sourceID), measurements: workspace.linkPreviewMeasurements,
                                loading: !workspace.forwardedMessages.isResolved(sourceID)))
        .onScrollVisibilityChange(threshold: 0.01) { onScreen = $0 }
        .onGeometryChange(for: Bool.self) { geometry in
            canRecord && isMessageContentVisible(size: geometry.size, viewport: geometry.bounds(of: .scrollView(axis: .vertical)))
        } action: { if $0 { onRead() } }
        .task(id: active) {
            if active { await workspace.forwardedMessages.watch(sourceID) }
        }
    }

    private var unavailable: some View {
        Label("メッセージが見つかりません", systemImage: "eye.slash").foregroundStyle(.secondary)
    }
}

extension WorkspaceStore {
    func canForward(to channel: Channel) -> Bool {
        active && joinedChannelIDs.contains(channel.id) && channel.canPost &&
        (channel.posting_policy != "managers" || channel.canManage(by: user)) && !linkChannelEncrypted(channel)
    }

    func forwardURL(in store: ConversationStore, messageID: String) -> URL? {
        guard active, store.active, store.userID == user.id, !store.blocked, !store.showingCachedMessages,
              let current = store.message(id: messageID), current.deleted_at == nil,
              !current.e2eeLegacy, !MessageLinks.isEncryptedRow(current),
              !linkChannelEncrypted(store.channel) else { return nil }
        return MessageLink.url(serverURL: client.serverURL, channelID: store.channel.id,
                               messageID: current.id, threadID: current.parent_id)
    }

    func forward(in store: ConversationStore, messageID: String, to destination: String,
                 comment: String, requestID: UUID) async throws -> Message {
        guard let url = forwardURL(in: store, messageID: messageID),
              let channel = channels.first(where: { $0.id == destination }), canForward(to: channel)
        else { throw ZooError.invalidConfiguration }
        let content = MessageLinks.forwardContent(url: url, comment: comment)
        guard store.validContent(content) else { throw ZooError.invalidConfiguration }
        return try await client.send(id: requestID.uuidString.lowercased(), channelID: channel.id,
                                     content: content, parentID: nil, attachmentIDs: [], sensitiveAttachmentIDs: [])
    }
}
