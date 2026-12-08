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
/// 操作の部品とブロックは、押せない状態で出す（操作は #877）。
struct MessageAppContentView: View {
    let content: MessageAppContent
    let message: Message
    let workspace: WorkspaceStore
    let isVisible: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let document = content.document {
                ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: isVisible,
                                  files: content.files, identifier: "message-components-\(message.id)")
            }
            ForEach(Array(content.blocks.enumerated()), id: \.offset) { index, block in
                switch block {
                case .card(let card):
                    MessageCardView(card: card, attachment: true, identifier: "message-block-\(message.id)-\(index)")
                case .text(let text):
                    Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                case .button(let label):
                    Button(label) {}.buttonStyle(.bordered).disabled(true)
                case .input(let label), .select(let label):
                    Text(label).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            // 展開は並びが変わりうるので、位置ではなくアプリと URL で見分ける（同じ組は出現順で区別する）。
            ForEach(Self.keyedUnfurls(content.unfurls), id: \.key) { index, key, unfurl in
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(unfurl.name) · APP").font(.caption).foregroundStyle(.secondary)
                    if let document = unfurl.document {
                        ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: isVisible,
                                          identifier: "message-unfurl-components-\(message.id)-\(index)")
                    } else if let card = unfurl.card {
                        MessageCardView(card: card, identifier: "message-unfurl-\(message.id)-\(index)")
                    }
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
