import SwiftUI
import ZooCore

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
    private var forwarding: ChatForwarding {
        ChatForwarding(active: active, user: user, serverURL: client.serverURL,
                       joined: joinedChannelIDs.contains, encrypted: linkChannelEncrypted)
    }

    func canForward(to channel: Channel) -> Bool { forwarding.canForward(to: channel) }

    func forwardURL(in store: ConversationStore, messageID: String) -> URL? {
        forwarding.url(for: store.message(id: messageID), in: store.access)
    }

    func forward(in store: ConversationStore, messageID: String, to destination: String,
                 comment: String, requestID: UUID) async throws -> Message {
        try await forwarding.send(action: .forward(messageID: messageID, to: destination, comment: comment),
                                  in: store.access, message: store.message(id:), channels: channels) { target, content in
            try await client.send(id: requestID.uuidString.lowercased(), channelID: target,
                                  content: content, parentID: nil, attachmentIDs: [], sensitiveAttachmentIDs: [])
        }
    }
}
