import SwiftUI

/// 連携カードの投稿（Webhook・Slack・アプリ）。本文の代わりに、カードを並べる。
struct MessageCardsView: View {
    let cards: [MessageCardData]
    let messageID: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(cards.enumerated()), id: \.offset) { index, card in
                MessageCardView(card: card, identifier: "message-card-\(messageID)-\(index)")
            }
        }
    }
}

/// 投稿に付くアプリの表示。添付の後に描く（Web の `MessageAppContent`）。
/// 操作の部品とブロックは、送り先のアプリ（`app_origin_id`）があるときに操作できる。ないとき（Webhook・Slack の取り込み）は押せない状態で出す。
struct MessageAppContentView: View {
    let content: MessageAppContent
    let message: Message
    let workspace: WorkspaceStore
    let isVisible: Bool

    /// 操作の送り先。暗号化チャンネルの行は `MessageAppContent` が空なので、ここへは来ない。
    private var target: ComponentInteraction.Target {
        ComponentInteraction.Target(appID: message.app_origin_id, messageID: message.id, surfaceID: nil, channelID: message.channel_id)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let document = content.document {
                ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: isVisible,
                                  files: content.files, identifier: "message-components-\(message.id)", target: target)
            }
            // 旧形式のブロックは、送り先のアプリ（`app_origin_id`、なければ投稿者のアプリ）があるときだけ出す（Web の `AppBlocks`）。
            if !content.blocks.isEmpty, let appID = message.app_origin_id ?? message.display_data?.author?.app_id {
                LegacyBlocksView(blocks: content.blocks, message: message, workspace: workspace, isVisible: isVisible,
                                 identifier: "message-block-\(message.id)",
                                 target: ComponentInteraction.Target(appID: appID, messageID: message.id, surfaceID: nil, channelID: message.channel_id))
            }
            // 展開は並びが変わりうるので、位置ではなくアプリと URL で見分ける（同じ組は出現順で区別する）。
            ForEach(Self.keyedUnfurls(content.unfurls), id: \.key) { index, key, unfurl in
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(unfurl.name) · APP").font(.caption).foregroundStyle(.secondary)
                    if let document = unfurl.document {
                        // 展開の部品は、サーバーが操作部品を拒む（`Context::Unfurl`）ので、送り先を渡さない。
                        ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: isVisible,
                                          identifier: "message-unfurl-components-\(message.id)-\(index)")
                    } else if let card = unfurl.card {
                        MessageCardView(card: card, identifier: "message-unfurl-\(message.id)-\(index)")
                    }
                    AppEntityButtons(unfurl: unfurl, message: message, workspace: workspace)
                }
            }
            ForEach(content.files, id: \.id) { file in
                AppFileButton(file: file).environment(\.componentContext, fileContext)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("message-app-content-\(message.id)")
    }

    static func keyedUnfurls(_ unfurls: [AppUnfurl]) -> [(index: Int, key: String, unfurl: AppUnfurl)] {
        var seen: [String: Int] = [:]
        return unfurls.enumerated().map { index, unfurl in
            let base = unfurl.appID + "|" + (unfurl.url ?? "")
            let count = seen[base, default: 0]
            seen[base] = count + 1
            return (index, base + "#" + String(count), unfurl)
        }
    }

    private var fileContext: ComponentContext {
        ComponentContext(message: message, workspace: workspace, isVisible: isVisible, files: content.files)
    }
}

/// 展開の「詳細」「コメント」。押したときだけ、そのアプリへ依頼を送る（`POST /api/apps/{id}/entities/requests`）。
/// `url` が https で、チャンネルがあるときだけ出す。ボタンごとに、送信中は押せない。
struct AppEntityButtons: View {
    let unfurl: AppUnfurl
    let message: Message
    let workspace: WorkspaceStore
    @State private var sending: Set<String> = []
    @State private var failed = false

    static let kinds: [(kind: String, title: String)] = [("details", "詳細"), ("comments", "コメント")]

    var body: some View {
        // 送る URL は、展開された元の文字列のまま（サーバーは、その投稿で展開した URL と照らし合わせる）。
        if MessageLinks.httpsURL(unfurl.url) != nil, let url = unfurl.url {
            HStack(spacing: 8) {
                ForEach(Self.kinds, id: \.kind) { item in
                    Button(item.title) { Task { await send(item.kind, url: url) } }
                        .buttonStyle(.borderless).font(.caption)
                        .disabled(sending.contains(item.kind))
                        .accessibilityIdentifier("app-entity-" + item.kind)
                }
            }
            if failed {
                Text(ComponentInteraction.actionFailed).font(.caption).foregroundStyle(.red)
            }
        }
    }

    private func send(_ kind: String, url: String) async {
        guard !sending.contains(kind) else { return }
        sending.insert(kind)
        failed = false
        defer { sending.remove(kind) }
        do {
            try await workspace.client.requestAppEntity(appID: unfurl.appID, kind: kind, url: url,
                                                        messageID: message.id, channelID: message.channel_id)
        } catch ZooError.expiredSession {
            workspace.onExpiredSession?()
        } catch { failed = true }
    }
}
